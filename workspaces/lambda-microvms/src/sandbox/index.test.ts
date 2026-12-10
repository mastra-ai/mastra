/**
 * The provider against the real sandboxd, run locally as a child process, with a fake Lambda MicroVMs client that
 * answers the control-plane calls and an endpoint that refuses traffic while the VM is not running (see the fake).
 * Every test has its own fake, registry and directory, so each runs alone.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LambdaMicrovmsClient, ResumeMicrovmCommand } from '@aws-sdk/client-lambda-microvms';
import { InMemoryStore, MastraCompositeStore } from '@mastra/core/storage';
import {
  createWorkspaceTools,
  FileExistsError,
  FileNotFoundError,
  IsDirectoryError,
  LocalFilesystem,
  SandboxAbortError,
  SandboxError,
  SandboxUnsupportedFeatureError,
  Workspace,
  WORKSPACE_TOOLS,
} from '@mastra/core/workspace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  awsError,
  createFakeLambdaMicrovms,
  FAKE_IMAGE_ARN,
  hookUrl,
  launchSandboxd,
} from '../testing/fake-lambda-microvms';
import type { FakeLambdaMicrovms, FakeLambdaMicrovmsOptions } from '../testing/fake-lambda-microvms';
import { Endpoint } from './endpoint';
import { GREP_TEXT_EXTENSIONS, LambdaMicrovmFilesystem } from './filesystem';
import type { LambdaMicrovmProcessHandle } from './process-manager';
import { DEFAULT_COMMAND_TIMEOUT_MS, LambdaMicrovmProcessManager } from './process-manager';
import {
  compareVersions,
  InMemoryMicrovmRegistry,
  LambdaMicrovmSandbox,
  MICROVM_STATE_TYPE,
  StorageMicrovmRegistry,
} from './index';
import type { LambdaMicrovmSandboxOptions, MicrovmRegistry } from './index';

let aws: FakeLambdaMicrovms;
let registry: InMemoryMicrovmRegistry;
let tmp: string;
const sandboxes: LambdaMicrovmSandbox[] = [];

const setup = (options: FakeLambdaMicrovmsOptions = {}) => {
  void aws?.close().catch(() => {});
  aws = createFakeLambdaMicrovms(options);
};
const make = (o: Partial<LambdaMicrovmSandboxOptions> = {}) => {
  const s = new LambdaMicrovmSandbox({
    id: 'sandbox-1',
    image: 'img',
    client: aws.client,
    registry,
    workingDirectory: tmp,
    ...o,
  });
  sandboxes.push(s);
  return s;
};
/** Core's own grep tool over a workspace with this filesystem. */
const grepTool = async (filesystem: LambdaMicrovmFilesystem | LocalFilesystem, args: Record<string, unknown>) => {
  const workspace = new Workspace({ filesystem });
  const tools = await createWorkspaceTools(workspace);
  return tools[WORKSPACE_TOOLS.FILESYSTEM.GREP]!.execute!(args as never, { workspace } as never);
};
const s3Fs = () =>
  ({
    id: 'fs-1',
    name: 'TestFS',
    provider: 's3',
    status: 'ready',
    getMountConfig: () => ({ type: 's3', bucket: 'b', region: 'eu-west-1' }),
  }) as never;
const count = (name: string, from = 0) => aws.calls.slice(from).filter(c => c === name).length;
const until = async (ok: () => boolean, ms = 5_000) => {
  for (const end = Date.now() + ms; !ok();) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 20));
  }
};

beforeEach(() => {
  setup();
  registry = new InMemoryMicrovmRegistry();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandboxd-'));
});
afterEach(async () => {
  for (const s of sandboxes.splice(0)) for (const pid of [...s.processes['_tracked'].keys()]) s.processes.release(pid);
  await aws.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('LambdaMicrovmSandbox commands and files', () => {
  it('creates a VM on first start and runs commands', async () => {
    const sandbox = make();
    expect(await sandbox.start()).toEqual({ outcome: 'created' });
    expect(aws.calls).toContain('RunMicrovm');
    const ok = await sandbox.executeCommand!('echo', ['hello world']);
    expect(ok).toMatchObject({ success: true, exitCode: 0, stdout: 'hello world\n' });
    const bad = await sandbox.executeCommand!('sh -c "echo oops >&2; exit 3"');
    expect(bad).toMatchObject({ success: false, exitCode: 3, stderr: 'oops\n' });
    expect((await sandbox.executeCommand!('pwd')).stdout.trim()).toBe(fs.realpathSync(tmp));
  });

  it('returns when a command exits, though a child it left in the background holds its output', async () => {
    const sandbox = make();
    const t = Date.now();
    const r = await sandbox.executeCommand!('echo hi; sleep 5 &');
    expect(Date.now() - t).toBeLessThan(3_000);
    expect(r).toMatchObject({ exitCode: 0, stdout: 'hi\n' });
  });

  it('reports the exit of a command whose left-behind child held its output, once that child ends', async () => {
    // The process manager drops a run's abort listener when the handle reports the exit (#32199): a provider that
    // learns it after wait() returned has to report it, or the listener stays for the life of the abort signal.
    const sandbox = make();
    const run = new AbortController();
    const h = await sandbox.processes.spawn('sleep 1 & exit 0', { abortSignal: run.signal });
    expect((await h.wait()).exitCode).toBe(0);
    expect(h.exitCode).toBeUndefined();
    const exited = await Promise.race([
      h.whenExited().then(() => true),
      new Promise<boolean>(resolve => setTimeout(resolve, 8_000, false)),
    ]);
    expect(exited).toBe(true);
    expect(h.exitCode).toBe(0);
  }, 15_000);

  it('streams a background process, takes stdin and closes it', async () => {
    const sandbox = make();
    const seen: string[] = [];
    const h = await sandbox.processes.spawn('cat', { onStdout: d => seen.push(d) });
    await h.sendStdin('one\n');
    await h.sendStdin('two\n');
    await h.closeStdin();
    const r = await h.wait();
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('one\ntwo\n');
    expect(seen.join('')).toBe('one\ntwo\n');
    expect(h.exitCode).toBe(0);
  });

  it('ends a command at its timeout and kills on request', async () => {
    const sandbox = make();
    const r = await sandbox.executeCommand!('sleep 30', [], { timeout: 1000 });
    expect(r).toMatchObject({ exitCode: 124, success: false, timedOut: true, killed: true });
    expect(r.stderr).toContain('Process timed out after 1000ms');
    const h = await sandbox.processes.spawn('sleep 30');
    expect(await h.kill()).toBe(true);
    expect((await h.wait()).exitCode).not.toBe(0);
  });

  it("gives every command E2B's 5-minute time limit unless the sandbox or the call sets one, and 0 for none", async () => {
    expect(DEFAULT_COMMAND_TIMEOUT_MS).toBe(300_000);
    expect(new LambdaMicrovmProcessManager().defaultTimeout).toBe(DEFAULT_COMMAND_TIMEOUT_MS);
    expect((make().processes as LambdaMicrovmProcessManager).defaultTimeout).toBe(DEFAULT_COMMAND_TIMEOUT_MS);
    const sandbox = make({ timeout: 500 });
    const bounded = await sandbox.processes.spawn('sleep 30');
    expect(await bounded.wait()).toMatchObject({ exitCode: 124, timedOut: true });
    const unbounded = await sandbox.processes.spawn('sleep 1; echo done', { timeout: 0 });
    expect(await unbounded.wait()).toMatchObject({ exitCode: 0, stdout: 'done\n' });
    await expect(sandbox.processes.spawn('true', { timeout: Number.NaN })).rejects.toThrow(RangeError);
    await expect(sandbox.processes.spawn('true', { timeout: -1 })).rejects.toThrow(RangeError);
  });

  it('leaves an exited process out of list() once get() has read it, as core dismisses it then', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('echo done');
    await h.wait();
    await until(() => h.exitCode !== undefined);
    expect((await sandbox.processes.list()).map(p => p.pid)).toContain(h.pid);
    expect(await sandbox.processes.get(h.pid)).toBeDefined();
    expect((await sandbox.processes.list()).map(p => p.pid)).not.toContain(h.pid);
  });

  it('leaves out only the dismissed record when a later process has its pid, and finds the later one by pid', async () => {
    const sandbox = make();
    const first = (await sandbox.processes.spawn('echo first')) as LambdaMicrovmProcessHandle;
    await first.wait();
    await until(() => first.exitCode !== undefined);
    expect(await sandbox.processes.get(first.pid)).toBeDefined(); // read once: core dismisses its pid
    const second = (await sandbox.processes.spawn('echo second')) as LambdaMicrovmProcessHandle;
    await second.wait();
    await until(() => second.exitCode !== undefined);
    // As when the OS gives the second process the first one's pid.
    aws.rewriteAnswer = (p, body) =>
      p === '/v1/processes'
        ? (body as { id: string; pid: string }[]).map(r => (r.id === second.ref ? { ...r, pid: first.pid } : r))
        : body;
    const listed = (await sandbox.processes.list()).filter(p => p.pid === first.pid);
    expect(listed.map(p => p.command)).toEqual(['echo second']);
    expect((await sandbox.processes.get(first.pid))?.command).toBe('echo second');
  });

  it('finds a process again by pid from a new manager, and lists it', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('echo out; sleep 30');
    await until(() => h.stdout.includes('out'));
    const again = make();
    await again.start();
    expect((await again.processes.list()).find(p => p.pid === h.pid)).toMatchObject({ running: true });
    const found = await again.processes.get(h.pid);
    expect(found?.pid).toBe(h.pid);
    await until(() => found!.stdout.includes('out'));
    await found!.kill();
  });

  it('reads a finished process found from a new manager before returning it, so that read dismisses it', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('echo out');
    await h.wait();
    const again = make();
    await again.start();
    const found = await again.processes.get(h.pid);
    expect(found?.exitCode).toBe(0);
    expect(found?.stdout).toBe('out\n');
    expect((await again.processes.list()).find(p => p.pid === h.pid)).toBeUndefined();
  });

  it('gives two lookups at once of a finished process its output and exit code, from a new manager', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('echo out');
    await h.wait();
    const again = make();
    await again.start();
    // The second lookup's listing is slow: the first has returned, and dismissed the process, before it would answer.
    const json = Endpoint.prototype.json;
    let lists = 0;
    vi.spyOn(Endpoint.prototype, 'json').mockImplementation(async function (this: Endpoint, p: string, o?: never) {
      if (p === '/v1/processes' && ++lists === 2) await new Promise(r => setTimeout(r, 500));
      return json.call(this, p, o);
    } as never);
    try {
      // The handle and exit code each lookup returned with, read as it returns.
      const lookup = () => again.processes.get(h.pid).then(found => ({ found, exitCode: found?.exitCode }));
      const [a, b] = await Promise.all([lookup(), lookup()]);
      expect(a.exitCode).toBe(0);
      expect(b.exitCode).toBe(0);
      expect(b.found).toBe(a.found);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('dismisses a finished process whose output a new manager could not read in time, once it reads it', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('echo out');
    await h.wait();
    const again = make();
    await again.start();
    // The first output poll answers only after the lookup stopped waiting for it.
    const json = Endpoint.prototype.json;
    let slowed = false;
    vi.spyOn(Endpoint.prototype, 'json').mockImplementation(async function (this: Endpoint, p: string, o?: never) {
      if (!slowed && p.endsWith('/output')) {
        slowed = true;
        await new Promise(r => setTimeout(r, 5_500));
      }
      return json.call(this, p, o);
    } as never);
    try {
      const found = await again.processes.get(h.pid);
      expect(found?.exitCode).toBeUndefined();
      await until(() => found?.exitCode !== undefined);
    } finally {
      vi.restoreAllMocks();
    }
    expect((await again.processes.list()).find(p => p.pid === h.pid)).toBeUndefined();
    expect(await again.processes.get(h.pid)).toBeUndefined();
  }, 15_000);

  it('gives two lookups of one pid at once the same handle, so stopping the sandbox pauses its only reader', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('sleep 30');
    const again = make();
    await again.start();
    const [a, b] = await Promise.all([again.processes.get(h.pid), again.processes.get(h.pid)]);
    expect(a).toBeDefined();
    expect(b).toBe(a);
    expect(again.processes['_tracked'].get(h.pid)).toBe(a);
    await h.kill();
  });

  it('keeps the exit code wait() returned when the VM ends before a left-behind child closes the output', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('sleep 30 & exit 3');
    expect((await h.wait()).exitCode).toBe(3);
    aws.endOnItsOwn('mvm-1');
    await until(() => h.exitCode !== undefined);
    expect(h.exitCode).toBe(3);
  });

  it('settles whenExited() when a handle is released while its process runs, so the abort listener goes', async () => {
    const sandbox = make();
    const run = new AbortController();
    const h = await sandbox.processes.spawn('sleep 30', { abortSignal: run.signal });
    sandbox.processes.release(h.pid);
    const settled = await Promise.race([
      h.whenExited().then(() => true),
      new Promise<boolean>(resolve => setTimeout(resolve, 3_000, false)),
    ]);
    expect(settled).toBe(true);
  });

  it('settles wait() at once when a handle is released while its output poll is in flight', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('sleep 30');
    await new Promise(r => setTimeout(r, 100)); // its reader is in a long poll by now
    sandbox.processes.release(h.pid);
    const r = await Promise.race([h.wait(), new Promise(resolve => setTimeout(resolve, 3_000, 'stuck'))]);
    expect(r).not.toBe('stuck');
  });

  it('never finds a dismissed record by pid when an older record has the same pid', async () => {
    const sandbox = make();
    const older = (await sandbox.processes.spawn('echo older')) as LambdaMicrovmProcessHandle;
    await older.wait();
    await until(() => older.exitCode !== undefined);
    const newer = (await sandbox.processes.spawn('echo newer')) as LambdaMicrovmProcessHandle;
    await newer.wait();
    await until(() => newer.exitCode !== undefined);
    expect(await sandbox.processes.get(newer.pid)).toBeDefined(); // the newer one is read, so dismissed
    // As when the OS gave the older process that pid too.
    aws.rewriteAnswer = (p, body) =>
      p === '/v1/processes'
        ? (body as { id: string; pid: string }[]).map(r => (r.id === older.ref ? { ...r, pid: newer.pid } : r))
        : body;
    expect((await sandbox.processes.list()).filter(p => p.pid === newer.pid).map(p => p.command)).toEqual([
      'echo older',
    ]);
    expect((await sandbox.processes.get(newer.pid))?.command).toBe('echo older');
  });

  it('records an exit learned after wait() on a @mastra/core without notifyExited (1.80 to 1.87)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const sandbox = make();
      const h = await sandbox.processes.spawn('sleep 1 & exit 0');
      // As on core before 1.88.0-alpha.6, which has no notifyExited(). Core's own call (when an exit is known at wait())
      // doesn't run here: the left-behind child holds the output past wait().
      Object.defineProperty(h, 'notifyExited', { value: undefined });
      expect((await h.wait()).exitCode).toBe(0);
      await until(() => h.exitCode !== undefined, 8_000);
      expect(h.exitCode).toBe(0);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 15_000);

  it('works on files through sandboxd', async () => {
    const fsys = make().filesystem;
    const f = path.join(tmp, 'notes', 'a.md');
    await fsys.writeFile(f, '# hi\nfind me here\n');
    expect(await fsys.readFile(f)).toBe('# hi\nfind me here\n');
    await fsys.appendFile(f, 'more\n');
    expect(await fsys.readFile(f, { encoding: 'utf8' })).toContain('more');
    const bin = path.join(tmp, 'b.bin');
    await fsys.writeFile(bin, Buffer.from([0, 1, 2, 255]));
    expect(Buffer.compare((await fsys.readFile(bin)) as Buffer, Buffer.from([0, 1, 2, 255]))).toBe(0);
    await expect(fsys.writeFile(f, 'x', { overwrite: false })).rejects.toBeInstanceOf(FileExistsError);
    expect((await fsys.stat(f)).type).toBe('file');
    // The media type from the name, so read_file sends a picture to the model as a picture.
    const png = path.join(tmp, 'image.png');
    await fsys.writeFile(png, Buffer.from([137, 80, 78, 71]));
    expect((await fsys.stat(png)).mimeType).toBe('image/png');
    expect((await fsys.stat(path.join(tmp, 'notes'))).mimeType).toBeUndefined();
    expect((await fsys.readdir(path.join(tmp, 'notes'))).map(e => e.name)).toEqual(['a.md']);
    expect((await fsys.walk!(tmp)).map(e => e.path)).toContain('notes/a.md');
    const g = await fsys.grep!({ pattern: 'find me', path: tmp, caseSensitive: true, includeHidden: false });
    expect(g).toEqual([{ path: 'notes/a.md', matches: [{ line: 2, column: 0, text: 'find me here' }] }]);
    // A directory copied without `recursive` is the caller's mistake, reported as such (Node's ERR_FS_EISDIR).
    await expect(fsys.copyFile(path.join(tmp, 'notes'), path.join(tmp, 'n2'))).rejects.toBeInstanceOf(IsDirectoryError);
    await fsys.copyFile(f, path.join(tmp, 'c.md'));
    await fsys.moveFile(path.join(tmp, 'c.md'), path.join(tmp, 'd.md'));
    expect(await fsys.exists(path.join(tmp, 'c.md'))).toBe(false);
    await fsys.deleteFile(path.join(tmp, 'd.md'));
    await expect(fsys.readFile(path.join(tmp, 'd.md'))).rejects.toBeInstanceOf(FileNotFoundError);
  });

  it("gives core's grep tool the same answer through sandboxd as the local filesystem gives", async () => {
    fs.mkdirSync(path.join(tmp, 'src', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'main.ts'), 'const foo = 1;\r\nconst bar = 2;\n  fooBar();\n');
    fs.writeFileSync(path.join(tmp, 'src', 'deep', 'u.ts'), 'export function foo() {}\n// 😀 foo\n');
    fs.writeFileSync(path.join(tmp, 'README.md'), 'no match here\n');
    const remote = new LambdaMicrovmFilesystem({ sandbox: make(), basePath: tmp });
    const native = vi.spyOn(remote, 'grep');
    for (const args of [
      { pattern: 'foo' },
      { pattern: 'foo', path: 'src' },
      { pattern: 'FOO', caseSensitive: false },
    ]) {
      const local = await grepTool(new LocalFilesystem({ basePath: tmp }), args);
      expect(await grepTool(remote, args)).toEqual(local);
      // The emoji is two UTF-16 units: 0-based column 6, printed 1-based.
      expect(String(local)).toContain('src/deep/u.ts:2:7:');
    }
    // The sandbox answered (no fallback to a host-side walk).
    expect(native).toHaveBeenCalledTimes(3);
    for (const r of native.mock.results) {
      expect(r.type).toBe('return');
      await expect(r.value).resolves.toBeDefined();
    }
  });

  it("spends core's match limit only on what its grep tool keeps: gitignored, .git, node_modules and non-text files are skipped", async () => {
    const put = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), text);
    };
    const many = 'import x;\n'.repeat(1500);
    put('.gitignore', 'dist/\n*.log\n/vendor\n');
    put('node_modules/aaa/index.js', many);
    put('dist/bundle.js', many);
    put('vendor/lib.ts', many);
    put('src/server.log', many);
    put('src/data.bin', many);
    put('.git/hooks/pre-commit.sh', many);
    put('src/main.ts', 'import { a } from "./a";\n');
    // A nested .gitignore with a negation: sandboxd can't parse it, so it skips nothing below it on its account.
    put('pkg/.gitignore', '*.ts\n!keep.ts\n');
    put('pkg/keep.ts', 'import keep;\n');
    put('pkg/drop.ts', 'import drop;\n');
    const remote = new LambdaMicrovmFilesystem({ sandbox: make(), basePath: tmp });
    const native = vi.spyOn(remote, 'grep');
    const local = new LocalFilesystem({ basePath: tmp });
    for (const args of [
      { pattern: 'import' },
      { pattern: 'import', includeHidden: true },
      { pattern: 'import', path: 'src' },
      { pattern: 'import', path: 'node_modules' },
    ]) {
      const expected = await grepTool(local, args);
      expect(await grepTool(remote, args), JSON.stringify(args)).toEqual(expected);
    }
    expect(String(await grepTool(local, { pattern: 'import' }))).toMatch(/^2 matches across 2 files/);
    expect(native).toHaveBeenCalledTimes(4);
    for (const r of native.mock.results) await expect(r.value).resolves.toBeDefined();
  });

  it('searches a symlinked file as core does, and does not follow a symlinked directory', async () => {
    fs.mkdirSync(path.join(tmp, 'real'));
    fs.writeFileSync(path.join(tmp, 'real', 'a.ts'), 'needle\n');
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.symlinkSync(path.join(tmp, 'real', 'a.ts'), path.join(tmp, 'src', 'linked.ts'));
    fs.symlinkSync(path.join(tmp, 'real'), path.join(tmp, 'src', 'linked-dir'));
    const remote = new LambdaMicrovmFilesystem({ sandbox: make(), basePath: tmp });
    const expected = await grepTool(new LocalFilesystem({ basePath: tmp }), { pattern: 'needle' });
    expect(String(expected)).toMatch(/^2 matches across 2 files/);
    expect(await grepTool(remote, { pattern: 'needle' })).toEqual(expected);
  });

  it('walks with nested .gitignore files when asked for them, and other hidden entries left out', async () => {
    const fsys = make().filesystem;
    await fsys.writeFile(path.join(tmp, 'sub', '.gitignore'), 'out\n');
    await fsys.writeFile(path.join(tmp, 'sub', '.env'), 'x');
    const plain = (await fsys.walk!(tmp)).map(e => e.path);
    expect(plain).not.toContain('sub/.gitignore');
    const withIgnores = (await fsys.walk!(tmp, { includeGitignoreFiles: true })).map(e => e.path);
    expect(withIgnores).toContain('sub/.gitignore');
    expect(withIgnores).not.toContain('sub/.env');
  });

  it('writes files with writeFiles, parents created, and refuses a per-file mode or an aborted signal', async () => {
    const sandbox = make();
    const a = path.join(tmp, 'app', 'src', 'index.mjs');
    const b = path.join(tmp, 'app', 'data.bin');
    await sandbox.writeFiles([
      { path: a, content: 'export {};\n' },
      { path: b, content: Buffer.from([0, 255]) },
    ]);
    expect(await sandbox.filesystem.readFile(a, { encoding: 'utf8' })).toBe('export {};\n');
    expect(Buffer.compare((await sandbox.filesystem.readFile(b)) as Buffer, Buffer.from([0, 255]))).toBe(0);
    await expect(sandbox.writeFiles([{ path: a, content: 'x', mode: 0o600 }])).rejects.toBeInstanceOf(
      SandboxUnsupportedFeatureError,
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      sandbox.writeFiles([{ path: a, content: 'x' }], { abortSignal: controller.signal }),
    ).rejects.toBeInstanceOf(SandboxAbortError);
    expect(await sandbox.filesystem.readFile(a, { encoding: 'utf8' })).toBe('export {};\n');
  });

  it("resolves the file tools' relative paths in the working directory, where commands run", async () => {
    const sandbox = make();
    const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
    const tools = await createWorkspaceTools(workspace);
    const context = { workspace } as never;
    await tools[WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]!.execute!(
      { path: 'hello.js', content: 'console.log("hi")' } as never,
      context,
    );
    expect(fs.readFileSync(path.join(tmp, 'hello.js'), 'utf8')).toBe('console.log("hi")');
    const run = await tools[WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]!.execute!(
      { command: 'cat hello.js' } as never,
      context,
    );
    expect(JSON.stringify(run)).toContain('console.log');
  });

  it('fails a command whose working directory is missing, and keeps serving', async () => {
    const sandbox = make();
    await expect(sandbox.executeCommand!('pwd', [], { cwd: path.join(tmp, 'not-mounted-yet') })).rejects.toThrow(
      /not-mounted-yet is not a directory/,
    );
    expect((await sandbox.executeCommand!('echo', ['still here'])).stdout).toBe('still here\n');
  });

  it('validates that the image has the shell every command needs', async () => {
    await make().start();
    const hook = (port: number) => fetch(hookUrl(port, 'validate'), { method: 'POST' });
    expect((await hook(aws.vm('mvm-1').hooks)).status).toBe(200);
    const { child, hooks } = await launchSandboxd({ SANDBOXD_SHELL: path.join(tmp, 'no-such-shell') });
    try {
      const r = await hook(hooks);
      expect(r.status).toBe(500);
      expect(await r.json()).toEqual({ error: `the image lacks ${path.join(tmp, 'no-such-shell')}` });
    } finally {
      child.kill();
    }
  });
});

describe('LambdaMicrovmSandbox suspend and resume', () => {
  it('suspends on stop, and a sandbox with the same id resumes the same VM', async () => {
    const sandbox = make();
    await sandbox.start();
    await sandbox._stop();
    await until(() => aws.vm('mvm-1').state === 'SUSPENDED');
    const again = make();
    expect(await again.start()).toEqual({ outcome: 'connected' });
    expect(count('ResumeMicrovm')).toBe(1);
    expect(aws.vm('mvm-1').state).toBe('RUNNING');
    expect(again.microvmId).toBe('mvm-1');
    expect((await again.executeCommand!('echo back')).stdout).toBe('back\n');
  });

  it('a process still being read neither wakes a VM its owner suspended nor calls AWS, and reads on after start', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('while true; do echo tick; sleep 0.1; done');
    await until(() => h.stdout.includes('tick'));
    const before = aws.calls.length;
    await sandbox._stop();
    await new Promise(r => setTimeout(r, 1500));
    expect(aws.vm('mvm-1').state).toBe('SUSPENDED');
    // Paused: only stop's own two calls. No resume, and no look at the VM's state when the suspend cut the reader's poll.
    expect(aws.calls.slice(before).sort()).toEqual(['GetMicrovm', 'SuspendMicrovm']);
    const seen = h.stdout.length;
    await sandbox.start();
    await until(() => h.stdout.length > seen);
    await h.kill();
    expect((await h.wait()).stdout).toContain('tick');
  });

  it('resumes again when a suspend from outside undoes its resume, rather than wait out the limit', async () => {
    const sandbox = make();
    await sandbox.start();
    await aws.suspendFromOutside('mvm-1');
    // As seen on AWS: an outside SuspendMicrovm about 0.3 s after the resume leaves the VM SUSPENDED, never SUSPENDING.
    aws.vm('mvm-1').loseNextResume = true;
    const t = Date.now();
    expect((await sandbox.executeCommand!('echo back')).stdout).toBe('back\n');
    expect(Date.now() - t).toBeLessThan(15_000);
    expect(count('ResumeMicrovm')).toBe(2);
    expect(sandbox.microvmId).toBe('mvm-1');
  }, 20_000);

  it('resumes a VM that was suspended from outside (the idle policy) for the next call on the same instance', async () => {
    const sandbox = make();
    await sandbox.start();
    await aws.suspendFromOutside('mvm-1');
    expect(aws.vm('mvm-1').state).toBe('SUSPENDED');
    // The endpoint answers 502 while the VM is suspended: the call resumes it and is sent again.
    expect((await sandbox.executeCommand!('echo awake')).stdout).toBe('awake\n');
    expect(count('ResumeMicrovm')).toBe(1);
  });

  it('a reader on a VM suspended from outside waits for it without resuming it', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('while true; do echo tick; sleep 0.1; done');
    await until(() => h.stdout.includes('tick'));
    await aws.suspendFromOutside('mvm-1');
    await new Promise(r => setTimeout(r, 1000));
    expect(count('ResumeMicrovm')).toBe(0);
    expect(aws.vm('mvm-1').state).toBe('SUSPENDED');
    const seen = h.stdout.length;
    // A call that needs the VM resumes it; the reader then reads on.
    await sandbox.filesystem.writeFile(path.join(tmp, 'x.txt'), 'x');
    await until(() => h.stdout.length > seen, 10_000);
    await h.kill();
  });

  it('calls in flight together on a suspended VM share one resume', async () => {
    const sandbox = make();
    await sandbox.start();
    await aws.suspendFromOutside('mvm-1');
    const other = make();
    await Promise.all([
      sandbox.executeCommand!('echo a'),
      sandbox.filesystem.writeFile(path.join(tmp, 'a.txt'), 'a'),
      sandbox.filesystem.exists(tmp),
      other.start(),
    ]);
    expect(count('ResumeMicrovm')).toBe(1);
  });

  it('waits out a resume another process started (ConflictException) instead of failing', async () => {
    setup({ transitionMs: 600 });
    const sandbox = make();
    await sandbox.start();
    await aws.suspendFromOutside('mvm-1');
    // Another process resumes it: the VM stays SUSPENDED while the resume hook runs.
    await aws.client.send(new ResumeMicrovmCommand({ microvmIdentifier: 'mvm-1' }));
    expect((await sandbox.executeCommand!('echo ok')).stdout).toBe('ok\n');
    expect(aws.conflicts).toContain('resume:SUSPENDED:resuming');
  });

  it('destroys a VM still suspending (ConflictException) once it is suspended', async () => {
    setup({ transitionMs: 400 });
    const sandbox = make();
    await sandbox.start();
    await sandbox._stop();
    expect(aws.vm('mvm-1').state).toBe('SUSPENDING');
    await sandbox._destroy();
    expect(sandbox.status).toBe('destroyed');
    expect(aws.conflicts).toContain('terminate:SUSPENDING');
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect(await registry.get('sandbox-1')).toBeUndefined();
  });

  it('a start right after a stop resumes the VM, though AWS still said RUNNING when the start first looked', async () => {
    // The start's lookup and its resume check both still see RUNNING; the wait for sandboxd then sees it suspending.
    setup({ staleReadsAfterSuspend: 2 });
    const sandbox = make();
    await sandbox.start();
    await sandbox._stop();
    await sandbox.start();
    expect(sandbox.status).toBe('running');
    expect(count('ResumeMicrovm')).toBe(1);
    expect((await sandbox.executeCommand!('echo back')).stdout).toBe('back\n');
  });

  it('two instances stopping the same VM at once send one SuspendMicrovm', async () => {
    const a = make();
    await a.start();
    const b = make();
    await b.start();
    await Promise.all([a._stop(), b._stop()]);
    expect(count('SuspendMicrovm')).toBe(1);
    expect(aws.conflicts).toEqual([]);
  });

  it('treats a suspend that conflicts with another transition as done once AWS says it is suspending', async () => {
    const sandbox = make();
    await sandbox.start();
    // Another process suspends it between this one's GetMicrovm and SuspendMicrovm.
    aws.failNext('SuspendMicrovm', Object.assign(new Error('conflict'), { name: 'ConflictException' }));
    void aws.suspendFromOutside('mvm-1');
    await sandbox._stop();
    expect(sandbox.status).toBe('stopped');
  });
});

describe('LambdaMicrovmSandbox endpoint refusals', () => {
  it('gets a fresh token when the endpoint refuses an expired one (403)', async () => {
    const sandbox = make();
    await sandbox.start();
    const tokens = count('CreateMicrovmAuthToken');
    aws.expireTokens();
    expect((await sandbox.executeCommand!('echo fresh')).stdout).toBe('fresh\n');
    expect(count('CreateMicrovmAuthToken')).toBe(tokens + 1);
  });

  it('sends again after the endpoint throttles (429)', async () => {
    const sandbox = make();
    await sandbox.start();
    aws.throttle(2);
    expect(await sandbox.filesystem.exists(tmp)).toBe(true);
  });
});

describe('LambdaMicrovmSandbox start', () => {
  it('reports one start of two racing on the same id as created and the other as connected, on one VM', async () => {
    const a = make();
    const b = make();
    const outcomes = await Promise.all([a.start(), b.start()]);
    expect(outcomes.map(o => o?.outcome).sort()).toEqual(['connected', 'created']);
    expect(a.microvmId).toBe(b.microvmId);
    expect((await registry.get('sandbox-1'))?.microvmId).toBe(a.microvmId);
    const loser = a.microvmId === 'mvm-1' ? 'mvm-2' : 'mvm-1';
    expect(aws.vm(loser).state).toBe('TERMINATED');
    expect((await a.executeCommand!('echo one')).stdout).toBe('one\n');
  });

  it('shares one VM between sandboxes given the same id and no registry, as the in-process default', async () => {
    const id = `shared-${Date.now()}`;
    const a = new LambdaMicrovmSandbox({ id, image: 'img', client: aws.client, workingDirectory: tmp });
    const b = new LambdaMicrovmSandbox({ id, image: 'img', client: aws.client, workingDirectory: tmp });
    sandboxes.push(a, b);
    expect(await a.start()).toEqual({ outcome: 'created' });
    expect(await b.start()).toEqual({ outcome: 'connected' });
    expect(b.microvmId).toBe(a.microvmId);
    expect(count('RunMicrovm')).toBe(1);
    await a._destroy();
  });

  it("records its VM in the app's Mastra storage, where another process finds it", async () => {
    const storage = new InMemoryStore();
    const first = make({ registry: undefined, storage });
    expect(await first.start()).toEqual({ outcome: 'created' });
    const state = await storage.getStore('threadState');
    expect(await state!.getState({ threadId: 'sandbox-1', type: MICROVM_STATE_TYPE })).toMatchObject({
      microvmId: first.microvmId,
    });
    // Another process: its own registry over the same storage.
    const other = make({ registry: new StorageMicrovmRegistry(storage) });
    expect(await other.start()).toEqual({ outcome: 'connected' });
    expect(other.microvmId).toBe(first.microvmId);
    expect(count('RunMicrovm')).toBe(1);
    await other.destroy();
    expect(await state!.getState({ threadId: 'sandbox-1', type: MICROVM_STATE_TYPE })).toBeUndefined();
  });

  it('shares one VM between sandboxes given the same storage in this process, even when started together', async () => {
    const storage = new InMemoryStore();
    const [a, b] = [make({ registry: undefined, storage }), make({ registry: undefined, storage })];
    const outcomes = await Promise.all([a.start(), b.start()]);
    expect(outcomes.map(o => o.outcome).sort()).toEqual(['connected', 'created']);
    expect(a.microvmId).toBe(b.microvmId);
    // At most one VM is left running: a launch that lost ended its own.
    expect([...aws.vms.values()].filter(v => v.state !== 'TERMINATED')).toHaveLength(1);
  });

  it('ends the VM that lost when two processes both recorded theirs before reading the other', async () => {
    const storage = new InMemoryStore();
    // Two processes whose writes cross: each put lands without seeing the other's, and both report success.
    let landed = 0;
    let bothLanded!: () => void;
    const crossed = new Promise<void>(r => (bothLanded = r));
    const crossing = (): MicrovmRegistry => {
      const inner = new StorageMicrovmRegistry(storage);
      return {
        get: id => inner.get(id),
        delete: (id, vm) => inner.delete(id, vm),
        async put(id, record) {
          const state = (await storage.getStore('threadState'))!;
          await state.setState({ threadId: id, type: MICROVM_STATE_TYPE, value: record });
          if (++landed === 2) bothLanded();
          await crossed;
          return true;
        },
      };
    };
    const [a, b] = [make({ registry: crossing() }), make({ registry: crossing() })];
    const outcomes = await Promise.all([a.start(), b.start()]);
    const recorded = (await new StorageMicrovmRegistry(storage).get('sandbox-1'))!.microvmId;
    expect(outcomes.map(o => o.outcome).sort()).toEqual(['connected', 'created']);
    expect([a.microvmId, b.microvmId]).toEqual([recorded, recorded]);
    const loser = recorded === 'mvm-1' ? 'mvm-2' : 'mvm-1';
    expect(aws.vm(loser).state).toBe('TERMINATED');
    expect(aws.vm(recorded).state).toBe('RUNNING');
  });

  it('says when its storage keeps threadState in memory, as other processes will not find the VM', async () => {
    const sandbox = make({ registry: undefined, storage: new InMemoryStore() });
    const warn = vi.spyOn(sandbox['logger'], 'warn');
    await sandbox.start();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/keeps threadState in memory/));
  });

  it('fails to start, saying what to do, when its storage has no threadState domain', async () => {
    const storage = new MastraCompositeStore({
      id: 'no-thread-state',
      default: new InMemoryStore(),
      domains: { threadState: false },
    });
    await expect(make({ registry: undefined, storage }).start()).rejects.toThrow(/no threadState domain/);
    expect(count('RunMicrovm')).toBe(0);
  });

  it('replaces a registered VM whose sandboxd is older, so rebuilding the image is enough to upgrade', async () => {
    await make().start();
    // The registered VM answers an older protocol once (an image built before the upgrade); the new VM is current.
    let first = true;
    aws.rewriteStatus = s => {
      const old = first;
      first = false;
      return old ? { ...s, protocol: 0 } : s;
    };
    const upgraded = make();
    expect(await upgraded.start()).toEqual({ outcome: 'created' });
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect(upgraded.microvmId).toBe('mvm-2');
    expect((await registry.get('sandbox-1'))?.microvmId).toBe('mvm-2');
  });

  it('ends the handles of a VM it replaced, even when the launch of the new one fails', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('sleep 30');
    await sandbox._stop();
    await until(() => aws.vm('mvm-1').state === 'SUSPENDED');
    // The VM is found on an older sandboxd at the next start and ended; the launch that would replace it fails.
    let first = true;
    aws.rewriteStatus = s => {
      const old = first;
      first = false;
      return old ? { ...s, protocol: 0 } : s;
    };
    aws.failNext('RunMicrovm', awsError('ServiceException'));
    await expect(sandbox.start()).rejects.toThrow();
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    const ended = await h.wait();
    expect(ended.exitCode).toBe(137);
  });

  it('replaces a registered VM whose sandboxd still asks for the key protocol 2 took from the run hook', async () => {
    await make().start();
    // Protocol 2 answered 401 EKEY, its protocol unsaid, to a caller without its key.
    let first = true;
    aws.replaceStatus = () => {
      const old = first;
      first = false;
      return old ? { status: 401, body: { error: 'wrong sandbox key', code: 'EKEY' } } : undefined;
    };
    const upgraded = make();
    expect(await upgraded.start()).toEqual({ outcome: 'created' });
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect((await registry.get('sandbox-1'))?.microvmId).toBe('mvm-2');
  });

  it('leaves a registered VM whose sandboxd is newer to the newer package, and says so', async () => {
    await make().start();
    aws.rewriteStatus = s => ({ ...s, protocol: 99 });
    const start = make().start();
    await expect(start).rejects.toThrow(/protocol 99/);
    await expect(start).rejects.toMatchObject({ code: 'SANDBOXD_PROTOCOL_MISMATCH' });
    await expect(start).rejects.toBeInstanceOf(SandboxError);
    expect(aws.vm('mvm-1').state).toBe('RUNNING');
    expect((await registry.get('sandbox-1'))?.microvmId).toBe('mvm-1');
    expect(count('RunMicrovm')).toBe(1);
  });

  it('honours the start abort signal while it resumes a registered VM', async () => {
    setup({ transitionMs: 3_000 });
    const sandbox = make();
    await sandbox.start();
    await sandbox._stop();
    await until(() => aws.vm('mvm-1').state === 'SUSPENDED', 10_000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const t = Date.now();
    await expect(make().start({ abortSignal: controller.signal })).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(1_500);
    expect(count('ResumeMicrovm')).toBe(1);
    // The abort leaves the shared resume running: a start joins it and returns once it is done, so the next test's
    // mvm-1 doesn't wait on this one.
    await make().start();
  });

  it("runs the owner's onStart hook on each start, with the outcome, before Mastra uses the VM", async () => {
    const seen: (string | undefined)[] = [];
    const onStart: LambdaMicrovmSandboxOptions['onStart'] = async ({ sandbox: sb, outcome }) => {
      seen.push(outcome);
      await sb.executeCommand!('touch', [path.join(tmp, `set-up-${seen.length}`)]);
    };
    expect(await make({ onStart }).start()).toEqual({ outcome: 'created' });
    expect(await make({ onStart }).start()).toEqual({ outcome: 'connected' });
    expect(seen).toEqual(['created', 'connected']);
    expect(fs.existsSync(path.join(tmp, 'set-up-2'))).toBe(true);
  });

  it('refuses an image whose sandboxd speaks another protocol, and ends and forgets that VM', async () => {
    aws.rewriteStatus = s => ({ ...s, protocol: 99 });
    const start = make().start();
    await expect(start).rejects.toThrow(/protocol 99/);
    await expect(start).rejects.toMatchObject({ code: 'SANDBOXD_PROTOCOL_MISMATCH' });
    await expect(start).rejects.toBeInstanceOf(SandboxError);
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect(await registry.get('sandbox-1')).toBeUndefined();
  });

  it('honours the start abort signal, and ends and forgets the VM it was waiting for', async () => {
    const controller = new AbortController();
    aws.rewriteStatus = s => {
      controller.abort();
      return s;
    };
    await expect(make().start({ abortSignal: controller.signal })).rejects.toThrow();
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect(await registry.get('sandbox-1')).toBeUndefined();
    const aborted = new AbortController();
    aborted.abort();
    const calls = aws.calls.length;
    await expect(make({ id: 'sandbox-2' }).start({ abortSignal: aborted.signal })).rejects.toThrow();
    expect(aws.calls.slice(calls)).not.toContain('RunMicrovm');
  });

  it('replaces a VM on another image version at the next start, and keeps one on the pinned version', async () => {
    const pinnedTo = (imageVersion: string) => make({ image: FAKE_IMAGE_ARN, imageVersion });
    await make().start();
    // mvm-1 runs version 1 (the image's latest when none was pinned). A sandbox pinned to version 2 ends it and starts one on 2.
    const pinned = pinnedTo('2');
    expect(await pinned.start()).toEqual({ outcome: 'created' });
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect(pinned.microvmId).toBe('mvm-2');
    expect(aws.runInputs.at(-1)).toMatchObject({ imageVersion: '2' });
    // Another sandbox pinned to the same version connects to it.
    const same = pinnedTo('2');
    expect(await same.start()).toEqual({ outcome: 'connected' });
    // A sandbox still pinned to the older version 1 (before it rolls) uses the newer VM rather than ending it.
    const older = pinnedTo('1');
    expect(await older.start()).toEqual({ outcome: 'connected' });
    expect(older.microvmId).toBe('mvm-2');
    // An unpinned sandbox uses whatever is there.
    const any = make();
    expect(await any.start()).toEqual({ outcome: 'connected' });
    expect(any.microvmId).toBe('mvm-2');
  });

  it('replaces a VM on another image ARN at the next start', async () => {
    await make({ image: FAKE_IMAGE_ARN }).start();
    const other = make({ image: 'arn:aws:lambda:us-east-1:111122223333:microvm-image:other' });
    expect(await other.start()).toEqual({ outcome: 'created' });
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect(other.microvmId).toBe('mvm-2');
  });
});

describe('LambdaMicrovmSandbox when the VM ends', () => {
  it("destroys the VM and forgets it though a handle's onStderr throws at the shutdown notice", async () => {
    const sandbox = make();
    const loud = await sandbox.processes.spawn('sleep 30', {
      onStderr: () => {
        throw new Error('caller bug');
      },
    });
    const quiet = await sandbox.processes.spawn('sleep 30');
    await sandbox._destroy();
    expect(sandbox.status).toBe('destroyed');
    expect(loud.exitCode).toBe(137);
    expect(quiet.exitCode).toBe(137);
    expect(await registry.get('sandbox-1')).toBeUndefined();
  });

  it('refuses a mount path that is not canonical, before mounting anything', async () => {
    const sandbox = make();
    await sandbox.start();
    const s3 = {
      id: 'fs-1',
      name: 'TestFS',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({ type: 's3', bucket: 'b', region: 'eu-west-1' }),
    } as never;
    for (const [given, canonical] of [
      ['/data/', '/data'],
      ['/data/.', '/data'],
      ['//data', '/data'],
    ]) {
      await expect(sandbox.mount(s3, given)).rejects.toThrow(`Use its canonical form, ${canonical}.`);
    }
  });

  it('cuts what ran there and starts a new VM for the next call', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('sleep 30');
    aws.endOnItsOwn('mvm-1');
    const cut = await h.wait();
    expect(cut.exitCode).toBe(137);
    expect(cut.stderr).toMatch(/the sandbox ended/);
    expect((await sandbox.executeCommand!('echo fresh')).stdout).toBe('fresh\n');
    expect(sandbox.microvmId).toBe('mvm-2');
    expect((await registry.get('sandbox-1'))?.microvmId).toBe('mvm-2');
  });

  it('retries a file call once on a new VM when the VM had ended before it', async () => {
    const sandbox = make();
    await sandbox.start();
    aws.endOnItsOwn('mvm-1');
    // Two calls in flight together: each gets its own retry, on the one new VM.
    await Promise.all([
      sandbox.filesystem.writeFile(path.join(tmp, 'after.txt'), 'ok'),
      sandbox.filesystem.writeFile(path.join(tmp, 'also.txt'), 'ok'),
    ]);
    expect(sandbox.microvmId).toBe('mvm-2');
    expect(await sandbox.filesystem.readFile(path.join(tmp, 'also.txt'))).toBe('ok');
  });

  it('ends a VM that AWS says runs but that answers nothing, cutting its processes, and starts a new one', async () => {
    // As when a VM's network connector is deleted while it runs: AWS still reports RUNNING, and no request is answered.
    const sandbox = make({ unresponsiveTimeoutMs: 1_500 });
    const h = await sandbox.processes.spawn('sleep 30');
    aws.stopAnswering('mvm-1');
    const cut = await h.wait();
    expect(cut.exitCode).toBe(137);
    expect(cut.stderr).toMatch(/stopped answering|answered no request/);
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect((await sandbox.executeCommand!('echo fresh')).stdout).toBe('fresh\n');
    expect(sandbox.microvmId).toBe('mvm-2');
    expect((await registry.get('sandbox-1'))?.microvmId).toBe('mvm-2');
  }, 20_000);

  it('leaves a VM that answered within the window: a short silence is not the end', async () => {
    const sandbox = make({ unresponsiveTimeoutMs: 60_000 });
    await sandbox.start();
    aws.stopAnswering('mvm-1');
    await expect(sandbox.processes.list()).rejects.toThrow();
    aws.vm('mvm-1').unreachable = false;
    await sandbox.processes.list();
    expect(aws.vm('mvm-1').state).toBe('RUNNING');
    expect(count('TerminateMicrovm')).toBe(0);
  }, 20_000);

  it('counts only time the VM runs as silence: a suspend between two unanswered requests does not end it', async () => {
    const sandbox = make({ unresponsiveTimeoutMs: 1_500 });
    await sandbox.start();
    aws.stopAnswering('mvm-1');
    await expect(sandbox.processes.list()).rejects.toThrow();
    // Suspended for longer than the limit, then resumed by the next request, which again gets no answer.
    await aws.suspendFromOutside('mvm-1');
    await new Promise(r => setTimeout(r, 1_700));
    await expect(sandbox.processes.list()).rejects.toThrow();
    expect(aws.vm('mvm-1').state).toBe('RUNNING');
    expect(count('TerminateMicrovm')).toBe(0);
    aws.vm('mvm-1').unreachable = false;
    await sandbox.processes.list();
    expect(sandbox.microvmId).toBe('mvm-1');
  }, 20_000);

  it('does not end a VM whose silence spans a suspend and a resume by another host', async () => {
    const sandbox = make({ unresponsiveTimeoutMs: 1_000 });
    await sandbox.start();
    aws.stopAnswering('mvm-1');
    await expect(sandbox.processes.list()).rejects.toThrow();
    await aws.suspendFromOutside('mvm-1');
    await new Promise(r => setTimeout(r, 1_200));
    // Another host resumes it: this process never sees the resume, and AWS gives no time for one.
    await aws.client.send(new ResumeMicrovmCommand({ microvmIdentifier: 'mvm-1' }));
    await until(() => aws.vm('mvm-1').state === 'RUNNING');
    await expect(sandbox.processes.list()).rejects.toThrow();
    expect(count('TerminateMicrovm')).toBe(0);
    // Silent for the whole limit again, now seen running: then it is ended.
    await new Promise(r => setTimeout(r, 1_100));
    await expect(sandbox.processes.list()).rejects.toThrow();
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
  }, 20_000);

  it('keeps the record of a launched VM it could not end, so the next start finds it', async () => {
    aws.rewriteStatus = s => ({ ...s, protocol: 99 });
    aws.failNext('TerminateMicrovm', awsError('ServiceException'));
    await expect(make().start()).rejects.toThrow(/protocol 99/);
    expect(aws.vm('mvm-1').state).toBe('RUNNING');
    expect((await registry.get('sandbox-1'))?.microvmId).toBe('mvm-1');
  });

  it('does not send an append again, to this VM or a new one, once it may have reached sandboxd', async () => {
    const sandbox = make({ unresponsiveTimeoutMs: 1 });
    await sandbox.start();
    const f = path.join(tmp, 'log.txt');
    await sandbox.filesystem.writeFile(f, 'one\n');
    // The VM stops answering (the silence starts), then a connection is cut mid-append and AWS says the VM ended:
    // sandboxd may have written the bytes before it did.
    aws.vm('mvm-1').unreachable = true;
    await expect(sandbox.processes.list()).rejects.toThrow();
    await new Promise(r => setTimeout(r, 10));
    aws.failNext('GetMicrovm', awsError('ResourceNotFoundException'));
    await expect(sandbox.filesystem.appendFile(f, 'two\n')).rejects.toMatchObject({
      name: 'MicrovmGoneError',
      requestMaybeDelivered: true,
    });
    expect(count('RunMicrovm')).toBe(1);
    expect(fs.readFileSync(f, 'utf8')).toBe('one\n');
  });

  it('sends an append cut by a suspend again to the same VM once, and sandboxd applies it once', async () => {
    const sandbox = make();
    await sandbox.start();
    const f = path.join(tmp, 'log.txt');
    await sandbox.filesystem.writeFile(f, 'one\n');
    // sandboxd appends, then the VM suspends before its answer gets back: the provider resumes the same VM and sends the
    // append again with the same request id, which sandboxd answers from the first attempt.
    aws.vm('mvm-1').suspendBeforeReply = (method, p) => method === 'PUT' && p === '/v1/fs/file';
    await sandbox.filesystem.appendFile(f, 'two\n');
    expect(count('ResumeMicrovm')).toBe(1);
    expect(sandbox.microvmId).toBe('mvm-1');
    expect(fs.readFileSync(f, 'utf8')).toBe('one\ntwo\n');
  });

  it('does not send an append cut by a suspend to a new VM when the token for the resend finds the VM ended', async () => {
    const sandbox = make();
    await sandbox.start();
    const f = path.join(tmp, 'log.txt');
    await sandbox.filesystem.writeFile(f, 'one\n');
    // sandboxd appends, the VM suspends before the answer gets back, and the provider resumes it. By the time the resend
    // needs a new token (the old one is past its reuse), the VM has ended.
    aws.vm('mvm-1').suspendBeforeReply = (method, p) => method === 'PUT' && p === '/v1/fs/file';
    const now = Date.now.bind(Date);
    let offset = 0;
    let resumed = false;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + offset);
    const send = aws.client.send.bind(aws.client);
    vi.spyOn(aws.client, 'send').mockImplementation((async (cmd: {
      constructor: { name: string };
      input: { microvmIdentifier?: string };
    }) => {
      const name = cmd.constructor.name;
      if (name === 'CreateMicrovmAuthTokenCommand' && resumed && cmd.input.microvmIdentifier === 'mvm-1') {
        throw awsError('ResourceNotFoundException');
      }
      const r = (await send(cmd as never)) as { state?: string };
      if (name === 'ResumeMicrovmCommand') resumed = true;
      if (name === 'GetMicrovmCommand' && resumed && r.state === 'RUNNING') offset = 55 * 60_000;
      return r;
    }) as never);
    try {
      await expect(sandbox.filesystem.appendFile(f, 'two\n')).rejects.toMatchObject({
        name: 'MicrovmGoneError',
        requestMaybeDelivered: true,
      });
    } finally {
      vi.restoreAllMocks();
    }
    expect(count('RunMicrovm')).toBe(1);
    expect(fs.readFileSync(f, 'utf8')).toBe('one\ntwo\n');
  });

  it('counts an error answer from sandboxd as an answer, so it ends a silence the VM recovered from', async () => {
    const sandbox = make({ unresponsiveTimeoutMs: 1 });
    await sandbox.start();
    // Silent long enough, while AWS reports it running, that the next unanswered request would end it.
    aws.vm('mvm-1').unreachable = true;
    await expect(sandbox.processes.list()).rejects.toThrow();
    await new Promise(r => setTimeout(r, 10));
    await expect(sandbox.processes.list()).rejects.toThrow();
    await new Promise(r => setTimeout(r, 10));
    // The VM answers again, with an error sandboxd gives no code (a working directory that doesn't exist).
    aws.vm('mvm-1').unreachable = false;
    await expect(sandbox.processes.spawn('true', { cwd: path.join(tmp, 'missing') })).rejects.toThrow();
    // A new silence starts from here: one unanswered request doesn't end the VM.
    aws.vm('mvm-1').unreachable = true;
    await expect(sandbox.processes.list()).rejects.not.toMatchObject({ name: 'MicrovmGoneError' });
    expect(aws.vm('mvm-1').state).toBe('RUNNING');
  });

  it("doesn't send an append to a new VM after the endpoint's 502 on a running VM it then ends", async () => {
    const sandbox = make({ unresponsiveTimeoutMs: 1 });
    await sandbox.start();
    const f = path.join(tmp, 'log.txt');
    await sandbox.filesystem.writeFile(f, 'one\n');
    // The VM has been silent while AWS reports it running, so the next unanswered request ends it.
    aws.vm('mvm-1').unreachable = true;
    await expect(sandbox.processes.list()).rejects.toThrow();
    await new Promise(r => setTimeout(r, 10));
    await expect(sandbox.processes.list()).rejects.toThrow();
    await new Promise(r => setTimeout(r, 10));
    aws.vm('mvm-1').unreachable = false;
    // As seen on AWS: sandboxd takes the append, then the endpoint answers 502 while the VM still runs.
    aws.vm('mvm-1').badGatewayAfterDelivery = (method, p) => method === 'PUT' && p === '/v1/fs/file';
    await expect(sandbox.filesystem.appendFile(f, 'two\n')).rejects.toMatchObject({
      name: 'MicrovmGoneError',
      requestMaybeDelivered: true,
    });
    expect(count('RunMicrovm')).toBe(1);
    expect(fs.readFileSync(f, 'utf8')).toBe('one\ntwo\n');
  });

  it("doesn't resend a change once sandboxd may have forgotten its request id, after the endpoint's 403", async () => {
    const sandbox = make();
    await sandbox.start();
    const f = path.join(tmp, 'log.txt');
    await sandbox.filesystem.writeFile(f, 'one\n');
    // The first attempt gets the endpoint's 403, and the fresh token comes six minutes later.
    aws.expireTokens();
    const now = Date.now.bind(Date);
    let offset = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + offset);
    const send = aws.client.send.bind(aws.client);
    vi.spyOn(aws.client, 'send').mockImplementation((async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'CreateMicrovmAuthTokenCommand') offset = 6 * 60_000;
      return send(cmd as never);
    }) as never);
    try {
      await expect(sandbox.filesystem.appendFile(f, 'two\n')).rejects.toMatchObject({ code: 'EUNKNOWN' });
    } finally {
      vi.restoreAllMocks();
    }
    expect(fs.readFileSync(f, 'utf8')).toBe('one\n');
  });

  it('does not send a write with expectedMtime to a new VM once it may have reached the ended one', async () => {
    const sandbox = make({ unresponsiveTimeoutMs: 1 });
    await sandbox.start();
    const f = path.join(tmp, 'guarded.txt');
    await sandbox.filesystem.writeFile(f, 'mine');
    const { modifiedAt } = await sandbox.filesystem.stat(f);
    aws.vm('mvm-1').unreachable = true;
    await expect(sandbox.processes.list()).rejects.toThrow();
    await new Promise(r => setTimeout(r, 10));
    vi.spyOn(sandbox.filesystem, 'stat').mockResolvedValueOnce({ modifiedAt } as never);
    aws.failNext('GetMicrovm', awsError('ResourceNotFoundException'));
    await expect(sandbox.filesystem.writeFile(f, 'later', { expectedMtime: modifiedAt })).rejects.toMatchObject({
      name: 'MicrovmGoneError',
      requestMaybeDelivered: true,
    });
    expect(count('RunMicrovm')).toBe(1);
  });

  it('refuses a write with expectedMtime when the stat fails for any reason but a missing file', async () => {
    const sandbox = make();
    await sandbox.start();
    const f = path.join(tmp, 'guarded.txt');
    await sandbox.filesystem.writeFile(f, 'mine');
    vi.spyOn(sandbox.filesystem, 'stat').mockRejectedValueOnce(new Error('connection reset'));
    await expect(sandbox.filesystem.writeFile(f, 'theirs', { expectedMtime: new Date(0) })).rejects.toThrow(
      'connection reset',
    );
    expect(fs.readFileSync(f, 'utf8')).toBe('mine');
    // A file that isn't there yet has nothing to be stale against.
    await sandbox.filesystem.writeFile(path.join(tmp, 'new.txt'), 'x', { expectedMtime: new Date(0) });
  });

  it('ends a launched VM when recording it fails, rather than leave it running unrecorded', async () => {
    const failing: MicrovmRegistry = {
      get: id => registry.get(id),
      put: async () => {
        throw new Error('database unavailable');
      },
      delete: (id, vm) => registry.delete(id, vm),
    };
    await expect(make({ registry: failing }).start()).rejects.toThrow('database unavailable');
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
  });

  it('keeps a VM that lost a start race and could not be ended, and ends it at the next destroy', async () => {
    const winner = make();
    await winner.start();
    // This start reads no record, launches mvm-2, then finds another process recorded mvm-1 first.
    let lookups = 0;
    const racing: MicrovmRegistry = {
      get: async id => (lookups++ === 0 ? undefined : registry.get(id)),
      put: async () => false,
      delete: (id, vm) => registry.delete(id, vm),
    };
    const loser = make({ registry: racing });
    aws.failNext('TerminateMicrovm', awsError('ServiceException'));
    expect(await loser.start()).toEqual({ outcome: 'connected' });
    expect(loser.microvmId).toBe('mvm-1');
    expect(aws.vm('mvm-2').state).toBe('RUNNING');
    await loser._destroy();
    expect(aws.vm('mvm-2').state).toBe('TERMINATED');
  });

  it('names a launched VM it could neither record nor end, and ends it at the next start', async () => {
    let down = true;
    const flaky: MicrovmRegistry = {
      get: id => registry.get(id),
      put: async (id, record) => {
        if (down) throw new Error('database unavailable');
        return registry.put(id, record);
      },
      delete: (id, vm) => registry.delete(id, vm),
    };
    const sandbox = make({ registry: flaky });
    aws.failNext('TerminateMicrovm', awsError('ServiceException'));
    const failed = await sandbox.start().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failed).toMatchObject({ code: 'MICROVM_UNRECORDED', details: { microvmId: 'mvm-1' } });
    expect((failed as Error).message).toMatch(/could not record MicroVM mvm-1.*database unavailable.*nor end it/);
    expect(aws.vm('mvm-1').state).toBe('RUNNING');
    // The registry is back: the next start ends the VM no record names before it launches another.
    down = false;
    await sandbox.start();
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect(sandbox.microvmId).not.toBe('mvm-1');
  });

  it('fails a destroy that could not end a VM no record names, and ends it at the next destroy', async () => {
    const failing: MicrovmRegistry = {
      get: id => registry.get(id),
      put: async () => {
        throw new Error('database unavailable');
      },
      delete: (id, vm) => registry.delete(id, vm),
    };
    const sandbox = make({ registry: failing });
    aws.failNext('TerminateMicrovm', awsError('ServiceException'));
    await expect(sandbox.start()).rejects.toMatchObject({ code: 'MICROVM_UNRECORDED' });
    aws.failNext('TerminateMicrovm', awsError('ServiceException'));
    await expect(sandbox._destroy()).rejects.toMatchObject({
      code: 'MICROVM_UNRECORDED',
      details: { microvmIds: ['mvm-1'] },
    });
    expect(sandbox.status).not.toBe('destroyed');
    expect(aws.vm('mvm-1').state).toBe('RUNNING');
    await sandbox._destroy();
    expect(sandbox.status).toBe('destroyed');
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
  });

  it('destroys a VM whose registry write failed yet was made, once the registered VM it is has ended', async () => {
    // The write reached the registry, but the call failed (a timeout, say): the VM is both recorded and kept as unrecorded.
    const lagging: MicrovmRegistry = {
      get: id => registry.get(id),
      put: async (id, record) => {
        await registry.put(id, record);
        throw new Error('database timed out');
      },
      delete: (id, vm) => registry.delete(id, vm),
    };
    const sandbox = make({ registry: lagging });
    aws.failNext('TerminateMicrovm', awsError('ServiceException'));
    await expect(sandbox.start()).rejects.toMatchObject({ code: 'MICROVM_UNRECORDED' });
    aws.failNext('TerminateMicrovm', awsError('ServiceException'));
    await sandbox._destroy();
    expect(sandbox.status).toBe('destroyed');
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect(await registry.get('sandbox-1')).toBeUndefined();
  });

  it('reads the VM again later when every state check after a failed suspend fails, and reads on', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('sleep 0.3; echo done');
    // SuspendMicrovm fails, then the three GetMicrovm calls right after it; a later one works.
    const send = aws.client.send.bind(aws.client);
    let suspendFailed = false;
    let reads = 0;
    vi.spyOn(aws.client, 'send').mockImplementation((async (cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'SuspendMicrovmCommand') {
        suspendFailed = true;
        throw awsError('ServiceException');
      }
      if (name === 'GetMicrovmCommand' && suspendFailed && reads++ < 3) throw awsError('ServiceException');
      return send(cmd as never);
    }) as never);
    await expect(sandbox.stop()).rejects.toThrow('ServiceException');
    const r = await Promise.race([h.wait(), new Promise(resolve => setTimeout(resolve, 8_000, 'stuck'))]);
    expect(r).toMatchObject({ exitCode: 0, stdout: 'done\n' });
  }, 15_000);

  it('still reads the VM again later after a failed suspend when a start fails before it reaches the readers', async () => {
    let registryDown = false;
    const flaky: MicrovmRegistry = {
      get: async id => {
        if (registryDown) throw new Error('database unavailable');
        return registry.get(id);
      },
      put: (id, record) => registry.put(id, record),
      delete: (id, vm) => registry.delete(id, vm),
    };
    const sandbox = make({ registry: flaky });
    const h = await sandbox.processes.spawn('sleep 0.3; echo done');
    // SuspendMicrovm fails, then the three GetMicrovm calls right after it; a later one works.
    const send = aws.client.send.bind(aws.client);
    let suspendFailed = false;
    let reads = 0;
    vi.spyOn(aws.client, 'send').mockImplementation((async (cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'SuspendMicrovmCommand') {
        suspendFailed = true;
        throw awsError('ServiceException');
      }
      if (name === 'GetMicrovmCommand' && suspendFailed && reads++ < 3) throw awsError('ServiceException');
      return send(cmd as never);
    }) as never);
    await expect(sandbox._stop()).rejects.toThrow('ServiceException');
    // A start fails at the registry, before it takes over the readers.
    registryDown = true;
    await expect(sandbox._start()).rejects.toThrow('database unavailable');
    registryDown = false;
    const r = await Promise.race([h.wait(), new Promise(resolve => setTimeout(resolve, 8_000, 'stuck'))]);
    expect(r).toMatchObject({ exitCode: 0, stdout: 'done\n' });
  }, 15_000);

  it('ends the handles when stop() finds the VM already ended, rather than leave them paused', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('sleep 30');
    // AWS ends the VM just as the sandbox stops: stop() pauses the readers before any of them sees the end.
    aws.endOnItsOwn('mvm-1');
    await sandbox.stop();
    const r = await Promise.race([h.wait(), new Promise(resolve => setTimeout(resolve, 5_000, 'stuck'))]);
    expect(r).toMatchObject({ exitCode: 137 });
    expect(await registry.get('sandbox-1')).toBeUndefined();
  }, 10_000);

  it('ends the handles when the VM turns out to have ended after a failed suspend', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('sleep 30');
    const send = aws.client.send.bind(aws.client);
    vi.spyOn(aws.client, 'send').mockImplementation((async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'SuspendMicrovmCommand') {
        aws.endOnItsOwn('mvm-1');
        throw awsError('ServiceException');
      }
      return send(cmd as never);
    }) as never);
    await expect(sandbox.stop()).rejects.toThrow('ServiceException');
    const r = await Promise.race([h.wait(), new Promise(resolve => setTimeout(resolve, 5_000, 'stuck'))]);
    expect(r).toMatchObject({ exitCode: 137 });
  }, 10_000);

  it('carries on with a VM whose suspend failed when the first state check after it fails too', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('sleep 0.3; echo done');
    // SuspendMicrovm fails, then so does the first GetMicrovm after it (the one before it, in suspend(), works).
    const send = aws.client.send.bind(aws.client);
    let suspendFailed = false;
    let readFailed = false;
    vi.spyOn(aws.client, 'send').mockImplementation((async (cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'SuspendMicrovmCommand') {
        suspendFailed = true;
        throw awsError('ServiceException');
      }
      if (name === 'GetMicrovmCommand' && suspendFailed && !readFailed) {
        readFailed = true;
        throw awsError('ServiceException');
      }
      return send(cmd as never);
    }) as never);
    await expect(sandbox.stop()).rejects.toThrow('ServiceException');
    expect(readFailed).toBe(true);
    expect(sandbox.microvmId).toBe('mvm-1');
    const r = await Promise.race([h.wait(), new Promise(resolve => setTimeout(resolve, 5_000, 'stuck'))]);
    expect(r).toMatchObject({ exitCode: 0, stdout: 'done\n' });
  }, 10_000);

  it("doesn't put back a VM that a destroy ended while a failed suspend's state check was on its way", async () => {
    const sandbox = make();
    await sandbox.start();
    // The state check after the failed suspend reads RUNNING; its answer arrives only after a destroy ended the VM.
    const send = aws.client.send.bind(aws.client);
    let suspendFailed = false;
    let held = false;
    vi.spyOn(aws.client, 'send').mockImplementation((async (cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'SuspendMicrovmCommand') {
        suspendFailed = true;
        throw awsError('ServiceException');
      }
      const r = await send(cmd as never);
      if (name === 'GetMicrovmCommand' && suspendFailed && !held) {
        held = true;
        await sandbox.destroy();
      }
      return r;
    }) as never);
    await expect(sandbox.stop()).rejects.toThrow('ServiceException');
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect(sandbox.microvmId).toBeUndefined();
  });

  it('carries on with a VM whose suspend failed, its handles still reading', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('sleep 0.3; echo done');
    aws.failNext('SuspendMicrovm', awsError('ServiceException'));
    await expect(sandbox.stop()).rejects.toThrow('ServiceException');
    expect(sandbox.microvmId).toBe('mvm-1');
    const r = await h.wait();
    expect(r).toMatchObject({ exitCode: 0 });
    expect(r.stdout).toBe('done\n');
  });

  it('runs commands in / without a workingDirectory, where the filesystem resolves relative paths', async () => {
    const sandbox = make({ workingDirectory: undefined });
    expect((await sandbox.executeCommand!('pwd')).stdout).toBe('/\n');
  });

  it('terminates and forgets on destroy, ending the handles on that VM', async () => {
    const sandbox = make();
    const h = await sandbox.processes.spawn('sleep 30');
    await sandbox._destroy();
    expect(aws.vm('mvm-1').state).toBe('TERMINATED');
    expect(await registry.get('sandbox-1')).toBeUndefined();
    const r = await h.wait();
    expect(r.exitCode).toBe(137);
    expect(r.stderr).toMatch(/destroyed/);
  });
});

describe('LambdaMicrovmSandbox configuration', () => {
  it('refuses a workspace mount overlapping a volume that a volumes function gives, before the first start', async () => {
    const sandbox = make({ volumes: async () => [{ fileSystemId: 'fs-0abc', mountPath: '/mnt/workspace' }] });
    const s3 = {
      id: 'fs-1',
      name: 'TestFS',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({ type: 's3', bucket: 'b', region: 'eu-west-1' }),
    } as never;
    await expect(sandbox.mount(s3, '/mnt/workspace/data')).rejects.toThrow('overlaps the volume at /mnt/workspace');
  });

  it('tracks a matching mount that a direct mount() finds in place, so a resume checks it', async () => {
    const sandbox = make();
    await sandbox.start();
    const s3 = {
      id: 'fs-1',
      name: 'TestFS',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({ type: 's3', bucket: 'b', region: 'eu-west-1' }),
    } as never;
    // Another instance mounted it already, with the same config.
    vi.spyOn(sandbox as never as { checkExistingMount: () => Promise<string> }, 'checkExistingMount').mockResolvedValue(
      'matching',
    );
    expect(await sandbox.mount(s3, '/data')).toEqual({ success: true, mountPath: '/data' });
    expect(sandbox.mounts.get('/data')).toMatchObject({ state: 'mounted' });
  });

  it('refuses to unmount a volume through the workspace unmount', async () => {
    const sandbox = make({ volumes: [{ fileSystemId: 'fs-0abc', mountPath: '/mnt/data' }] });
    await expect(sandbox.unmount('/mnt/data')).rejects.toThrow('overlaps the volume at /mnt/data');
    await expect(sandbox.unmount('/mnt')).rejects.toThrow('overlaps the volume at /mnt/data');
    expect(aws.calls).toEqual([]);
  });

  it('still unmounts a workspace mount after the volume list adds an overlapping path', async () => {
    let list: { fileSystemId: string; mountPath: string }[] = [];
    const sandbox = make({ volumes: async () => list });
    sandbox.mounts.add({
      '/data': {
        id: 'fs-1',
        name: 'TestFS',
        provider: 's3',
        status: 'ready',
        getMountConfig: () => ({ type: 's3', bucket: 'b', region: 'eu-west-1' }),
      } as never,
    });
    await sandbox._start();
    expect(sandbox.mounts.entries.has('/data')).toBe(true);
    // The list now names /data, which the workspace mount there keeps from being applied: the mount can still go.
    list = [{ fileSystemId: 'fs-0abc', mountPath: '/data' }];
    await sandbox.unmount('/data');
    expect(sandbox.mounts.entries.has('/data')).toBe(false);
    await expect(sandbox.unmount('/data')).rejects.toThrow('overlaps the volume at /data');
  });

  it('gives up a workspace mount after a volume check refused the list for overlapping it', async () => {
    let list: { fileSystemId: string; mountPath: string }[] = [];
    const sandbox = make({ volumes: async () => list });
    sandbox.mounts.add({ '/data': s3Fs() });
    await sandbox._start();
    list = [{ fileSystemId: 'fs-0abc', mountPath: '/data' }];
    await expect(sandbox.refreshVolumes()).rejects.toThrow('overlaps the workspace mount at /data');
    await sandbox.unmount('/data');
    expect(sandbox.mounts.entries.has('/data')).toBe(false);
  });

  it('refuses to unmount an applied volume, even where a workspace mount entry was added at its path', async () => {
    let list: { fileSystemId: string; mountPath: string }[] = [];
    const sandbox = make({ volumes: async () => list });
    await sandbox._start();
    list = [{ fileSystemId: 'fs-0abc', mountPath: '/data' }];
    // The apply checks the list and records its paths, whatever the mount commands then do on this host.
    await sandbox.refreshVolumes().catch(() => {});
    sandbox.mounts.add({ '/data': s3Fs() });
    await expect(sandbox.unmount('/data')).rejects.toThrow('overlaps the volume at /data');
  });

  it('fails a start with auto-resume and workspace mounts, rather than start without the mounts', async () => {
    const sandbox = make({ idlePolicy: { autoResumeEnabled: true } });
    sandbox.mounts.add({
      '/data': {
        id: 'fs-1',
        name: 'TestFS',
        provider: 's3',
        status: 'ready',
        getMountConfig: () => ({ type: 's3', bucket: 'b', region: 'eu-west-1' }),
      } as never,
    });
    await expect(sandbox.start()).rejects.toThrow(/can't be used with workspace mounts/);
    expect(count('RunMicrovm')).toBe(0);
  });

  it('refuses a workspace mount on an adopted VM that another process launched with auto-resume', async () => {
    await make({ idlePolicy: { autoResumeEnabled: true } }).start();
    const later = make();
    expect(await later.start()).toEqual({ outcome: 'connected' });
    const s3 = {
      id: 'fs-1',
      name: 'TestFS',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({ type: 's3', bucket: 'b', region: 'eu-west-1' }),
    } as never;
    await expect(later.mount(s3, '/data')).rejects.toThrow(/MicroVM mvm-1 has autoResumeEnabled on/);
  });

  it('refuses an auto-resume VM before applying volumes to it, with replaceVmOnVolumeRemoval', async () => {
    await make({ idlePolicy: { autoResumeEnabled: true } }).start();
    let listed = 0;
    const withVolumes = make({
      replaceVmOnVolumeRemoval: true,
      volumes: async () => (listed++, [{ fileSystemId: 'fs-0abc', mountPath: '/mnt/w' }]),
    });
    // Refused before the apply runs: the error names auto-resume, and the volumes were never even listed.
    await expect(withVolumes.start()).rejects.toThrow(/MicroVM mvm-1 has autoResumeEnabled on/);
    expect(listed).toBe(0);
  });

  it('refuses to use a VM another process launched with auto-resume when this one has volumes', async () => {
    // Launched elsewhere for the same id, with auto-resume and no volumes.
    await make({ idlePolicy: { autoResumeEnabled: true } }).start();
    const withVolumes = make({ volumes: [{ fileSystemId: 'fs-0abc', mountPath: '/mnt/w' }] });
    await expect(withVolumes.start()).rejects.toThrow(/MicroVM mvm-1 has autoResumeEnabled on/);
    expect(aws.vm('mvm-1').state).toBe('RUNNING');
  });

  it('refuses a workspace mount path that shares, sits inside or holds a volume path', async () => {
    const sandbox = make({ volumes: [{ fileSystemId: 'fs-0abc', mountPath: '/mnt/workspace' }] });
    const s3 = {
      id: 'fs-1',
      name: 'TestFS',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({ type: 's3', bucket: 'b', region: 'eu-west-1' }),
    } as never;
    for (const at of ['/mnt/workspace', '/mnt/workspace/data', '/mnt']) {
      await expect(sandbox.mount(s3, at)).rejects.toThrow(`${at} overlaps the volume at /mnt/workspace`);
    }
  });

  it('refuses auto-resume with volumes or workspace mounts, whose checks after a resume AWS would skip', async () => {
    const idlePolicy = { autoResumeEnabled: true };
    expect(() => make({ idlePolicy, volumes: [{ fileSystemId: 'fs-0abc', mountPath: '/mnt/w' }] })).toThrow(
      /can't be used with volumes/,
    );
    const sandbox = make({ idlePolicy });
    await sandbox.start();
    const s3 = {
      id: 'fs-1',
      name: 'TestFS',
      provider: 's3',
      status: 'ready',
      getMountConfig: () => ({ type: 's3', bucket: 'b', region: 'eu-west-1' }),
    } as never;
    await expect(sandbox.mount(s3, '/data')).rejects.toThrow(/can't be used with workspace mounts/);
    // Without either, auto-resume is sent as given.
    expect(aws.runInputs[0]?.idlePolicy?.autoResumeEnabled).toBe(true);
  });

  it('gives the VM the 8-hour lifetime by default and refuses one outside 1 to 28,800 seconds', async () => {
    await make().start();
    expect(aws.runInputs[0]?.maximumDurationInSeconds).toBe(28_800);
    for (const bad of [0, 28_801, 1.5]) {
      expect(() => make({ maximumDurationInSeconds: bad })).toThrow(RangeError);
    }
  });

  it('sends an idle policy that keeps a stopped VM for its lifetime, with auto-resume off', async () => {
    await make({ maximumDurationInSeconds: 7200 }).start();
    expect(aws.runInputs[0]?.idlePolicy).toEqual({
      maxIdleDurationSeconds: 300,
      suspendedDurationSeconds: 7200,
      autoResumeEnabled: false,
    });
    expect(make({ idlePolicy: { maxIdleDurationSeconds: 60 } }).idlePolicy).toEqual({
      maxIdleDurationSeconds: 60,
      suspendedDurationSeconds: 28_800,
      autoResumeEnabled: false,
    });
    // AWS's ranges (IdlePolicy API reference): idle at least 60 s; suspended at least 0 (end once suspended).
    expect(make({ idlePolicy: { suspendedDurationSeconds: 0 } }).idlePolicy.suspendedDurationSeconds).toBe(0);
    for (const bad of [
      { maxIdleDurationSeconds: 59 },
      { maxIdleDurationSeconds: 28_801 },
      { suspendedDurationSeconds: -1 },
    ]) {
      expect(() => make({ idlePolicy: bad }), JSON.stringify(bad)).toThrow(RangeError);
    }
  });

  it('defaults ingress to the region HTTP_INGRESS connector, and sends the VM no secret of its own', async () => {
    await make().start();
    expect(aws.runInputs[0]).toMatchObject({
      imageIdentifier: 'img',
      ingressNetworkConnectors: ['arn:aws:lambda:us-east-1:aws:network-connector:aws-network-connector:HTTP_INGRESS'],
    });
    expect(aws.runInputs[0]?.runHookPayload).toBeUndefined();
    expect(await registry.get('sandbox-1')).toEqual({ microvmId: 'mvm-1', endpoint: expect.any(String) });
  });

  it('clones its configuration, with idleTimeoutMinutes as the idle time before suspend', async () => {
    const sandbox = make({ maximumDurationInSeconds: 3600 });
    const clone = sandbox.clone({ id: 'sandbox-2', idleTimeoutMinutes: 30 });
    sandboxes.push(clone);
    expect(clone.id).toBe('sandbox-2');
    await clone.start();
    expect(aws.runInputs.at(-1)).toMatchObject({
      imageIdentifier: 'img',
      maximumDurationInSeconds: 3600,
      idlePolicy: { maxIdleDurationSeconds: 1800, suspendedDurationSeconds: 3600, autoResumeEnabled: false },
    });
    expect((await clone.executeCommand!('pwd')).stdout.trim()).toBe(fs.realpathSync(tmp));
    expect(await registry.get('sandbox-2')).toMatchObject({ microvmId: clone.microvmId });
    expect(() => sandbox.clone({ idleTimeoutMinutes: 481 })).toThrow(RangeError);
  });

  it('destroys the AWS client it built itself, never one it was given', async () => {
    const destroy = vi.spyOn(LambdaMicrovmsClient.prototype, 'destroy');
    try {
      await new LambdaMicrovmSandbox({ image: 'img', region: 'us-east-1' })._destroy();
      expect(destroy).toHaveBeenCalledTimes(1);
      const given = new LambdaMicrovmsClient({ region: 'us-east-1' });
      await new LambdaMicrovmSandbox({ image: 'img', client: given })._destroy();
      expect(destroy).toHaveBeenCalledTimes(1);
      given.destroy();
    } finally {
      destroy.mockRestore();
    }
  });
});

describe('grep text extensions', () => {
  it("keeps the extensions core's grep searches", () => {
    const local = new LocalFilesystem({ basePath: os.tmpdir() });
    const probes = [
      ...GREP_TEXT_EXTENSIONS,
      ...['.cjs', '.cts', '.mts', '.map', '.lockb', '.cfg', '.conf', '.rst', '.adoc', '.tex', '.bat', '.ps1'],
      ...[
        '.pl',
        '.pm',
        '.scala',
        '.clj',
        '.ex',
        '.exs',
        '.erl',
        '.hs',
        '.ml',
        '.fs',
        '.cs',
        '.vb',
        '.m',
        '.mm',
        '.zig',
      ],
      ...['.nim', '.jl', '.groovy', '.dockerfile', '.mk', '.cmake', '.gitignore', '.editorconfig', '.txt~', '.json5'],
      ...['.yml.example', '.astro', '.prisma', '.hcl', '.nix', '.vim', '.el', '.org', '.asciidoc', '.pug', '.styl'],
      ...['.png', '.jpg', '.gif', '.pdf', '.zip', '.gz', '.wasm', '.bin', '.exe', '.so', '.ttf', '.woff2', '.mp4'],
    ];
    for (const ext of probes) expect(GREP_TEXT_EXTENSIONS.includes(ext), ext).toBe(local.isTextFile(`f${ext}`));
  });
});

describe('compareVersions', () => {
  it('compares image versions part by part as numbers', () => {
    expect(compareVersions('3.0', '2.0')).toBe(1);
    expect(compareVersions('2.0', '10.0')).toBe(-1);
    expect(compareVersions('3', '3.0')).toBe(0);
    expect(compareVersions('3.1', '3.0')).toBe(1);
  });
});
