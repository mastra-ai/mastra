// The native filesystem and writeFiles(), against a fake install whose
// sandboxes keep their disks in directories, and whose commands run in a real
// shell there.
import assert from 'node:assert/strict';
import { readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  DirectoryNotEmptyError,
  DirectoryNotFoundError,
  FileExistsError,
  FileNotFoundError,
  IsDirectoryError,
  NotDirectoryError,
  SandboxAbortError,
  StaleFileError,
} from '@mastra/core/workspace';
import { TransportError } from '@sahara-sh/client';
import { afterAll, test } from 'vitest';

import { FakeInstall, realShell, sandboxOn } from '../../test/fake-install';
import type { SaharaSandbox } from '../index';

const installs: FakeInstall[] = [];
async function started(
  options: { workingDirectory?: string } = {},
): Promise<{ fake: FakeInstall; sandbox: SaharaSandbox; root: string }> {
  const fake = new FakeInstall();
  installs.push(fake);
  fake.script = realShell;
  const sandbox = sandboxOn(fake, options);
  await sandbox._start();
  return { fake, sandbox, root: fake.rootOf(sandbox.sandboxId!) };
}
afterAll(() => {
  for (const made of installs) {
    made.dispose();
  }
});

test('a file is written whole, read back as text or bytes, and its directory made by one command', async () => {
  const { fake, sandbox, root } = await started();
  const files = sandbox.filesystem;

  await files.writeFile('/app/src/index.ts', 'export {}');

  assert.equal(await files.readFile('/app/src/index.ts', { encoding: 'utf8' }), 'export {}');
  assert.deepEqual(await files.readFile('/app/src/index.ts'), Buffer.from('export {}'));
  assert.equal(await readFile(join(root, 'app/src/index.ts'), 'utf8'), 'export {}');
  assert.equal([...fake.commandsById.values()].length, 1);
  // A second write into the same directory needs no command.
  await files.writeFile('/app/src/other.ts', 'x');
  assert.equal([...fake.commandsById.values()].length, 1);
});

test('relative paths start from the working directory', async () => {
  const { sandbox, root } = await started({ workingDirectory: '/work' });

  await sandbox.filesystem.writeFile('notes/a.txt', 'a');

  assert.equal(await readFile(join(root, 'work/notes/a.txt'), 'utf8'), 'a');
  assert.equal(await sandbox.filesystem.getCommandCwd(), '/work');
});

test("errors are Mastra's: missing files, directories read as files, and files where directories are wanted", async () => {
  const { sandbox } = await started();
  const files = sandbox.filesystem;
  await files.writeFile('/d/f.txt', 'f');

  await assert.rejects(files.readFile('/nothing.txt'), FileNotFoundError);
  await assert.rejects(files.readFile('/d'), IsDirectoryError);
  await assert.rejects(files.stat('/nothing'), FileNotFoundError);
  await assert.rejects(files.readdir('/nothing'), DirectoryNotFoundError);
  await assert.rejects(files.readdir('/d/f.txt'), NotDirectoryError);
  await assert.rejects(files.deleteFile('/d'), IsDirectoryError);
  await assert.rejects(files.deleteFile('/nothing.txt'), FileNotFoundError);
  await files.deleteFile('/nothing.txt', { force: true });
  await assert.rejects(files.rmdir('/d'), DirectoryNotEmptyError);
  await assert.rejects(files.rmdir('/d/f.txt'), NotDirectoryError);
  await assert.rejects(files.mkdir('/d/f.txt'), FileExistsError);
  await assert.rejects(files.mkdir('/none/deeper', { recursive: false }), DirectoryNotFoundError);
  await assert.rejects(files.writeFile('/none/f.txt', 'x', { recursive: false }), DirectoryNotFoundError);
});

test('stat() and exists() say what a path is, with no command', async () => {
  const { fake, sandbox } = await started();
  const files = sandbox.filesystem;
  const before = Date.now() - 1_000;
  await files.writeFile('/d/f.txt', 'hello');

  const file = await files.stat('/d/f.txt');
  const directory = await files.stat('/d');

  assert.equal(file.type, 'file');
  assert.equal(file.name, 'f.txt');
  assert.equal(file.path, '/d/f.txt');
  assert.equal(file.size, 5);
  assert.equal(file.mimeType, 'text/plain');
  assert.ok(file.modifiedAt.getTime() >= before);
  assert.equal(directory.type, 'directory');
  assert.equal(directory.size, 0);
  assert.equal(await files.exists('/d/f.txt'), true);
  assert.equal(await files.exists('/d/g.txt'), false);
  const commands = [...fake.commandsById.values()].length;
  assert.equal(commands, 1);
});

test('readdir() lists a level, or every level, page after page, by extension', async () => {
  const { sandbox, root } = await started();
  const files = sandbox.filesystem;
  for (const path of ['/t/a.ts', '/t/b.js', '/t/c.ts', '/t/sub/d.ts', '/t/sub/deep/e.ts']) {
    await files.writeFile(path, 'x');
  }
  await symlink('a.ts', join(root, 't/link'));

  const one = await files.readdir('/t');
  assert.deepEqual(
    one.map(entry => [entry.name, entry.type]),
    [
      ['a.ts', 'file'],
      ['b.js', 'file'],
      ['c.ts', 'file'],
      ['link', 'file'],
      ['sub', 'directory'],
    ],
  );
  assert.deepEqual(
    one.find(entry => entry.name === 'link'),
    { name: 'link', type: 'file', isSymlink: true, symlinkTarget: 'a.ts' },
  );
  assert.equal(one.find(entry => entry.name === 'a.ts')?.size, 1);

  const all = await files.readdir('/t', { recursive: true, extension: '.ts' });
  assert.deepEqual(
    all.filter(entry => entry.type === 'file').map(entry => entry.name),
    ['a.ts', 'c.ts', 'sub/d.ts', 'sub/deep/e.ts'],
  );

  const shallow = await files.readdir('/t', { recursive: true, maxDepth: 0 });
  assert.equal(
    shallow.some(entry => entry.name.startsWith('sub/')),
    false,
  );
});

test("delete, rmdir, mkdir, copy and move do what Mastra's own filesystem does", async () => {
  const { sandbox, root } = await started();
  const files = sandbox.filesystem;
  await files.writeFile('/a/one.txt', 'one');

  await files.copyFile('/a/one.txt', '/b/copy.txt');
  assert.equal(await readFile(join(root, 'b/copy.txt'), 'utf8'), 'one');
  await assert.rejects(files.copyFile('/a/one.txt', '/b/copy.txt', { overwrite: false }), FileExistsError);
  await assert.rejects(files.copyFile('/a', '/c'), IsDirectoryError);
  await files.copyFile('/a', '/c', { recursive: true });
  assert.equal(await readFile(join(root, 'c/one.txt'), 'utf8'), 'one');
  await assert.rejects(files.copyFile('/missing', '/x'), FileNotFoundError);

  await files.moveFile('/b/copy.txt', '/m/moved.txt');
  assert.equal(await files.exists('/b/copy.txt'), false);
  assert.equal(await readFile(join(root, 'm/moved.txt'), 'utf8'), 'one');
  await assert.rejects(files.moveFile('/c/one.txt', '/m/moved.txt', { overwrite: false }), FileExistsError);
  await assert.rejects(files.moveFile('/missing', '/x'), FileNotFoundError);

  await files.mkdir('/new/deep/dir');
  await files.mkdir('/new/deep/dir');
  assert.ok((await stat(join(root, 'new/deep/dir'))).isDirectory());
  await files.rmdir('/new/deep/dir');
  assert.equal(await files.exists('/new/deep/dir'), false);
  await files.rmdir('/new', { recursive: true });
  assert.equal(await files.exists('/new'), false);
  await files.rmdir('/new', { force: true });

  await files.deleteFile('/a/one.txt');
  assert.equal(await files.exists('/a/one.txt'), false);
});

test('a sandbox made with a working directory that is not there makes it, from the root', async () => {
  const { fake, root } = await started({ workingDirectory: '/root/app' });

  assert.ok((await stat(join(root, 'root/app'))).isDirectory());
  const made = [...fake.commandsById.values()][0]!.run;
  assert.equal(made.shell, "mkdir -p -- '/root/app'");
  assert.equal(made.cwd, '/');
  assert.equal(made.stdin, false);
});

test('file commands run from the root, so a working directory that is gone does not stop them', async () => {
  const { fake, sandbox, root } = await started({ workingDirectory: '/work' });
  await sandbox.filesystem.writeFile('/a/one.txt', 'one');

  await sandbox.filesystem.copyFile('/a/one.txt', '/b/copy.txt');

  assert.equal(await readFile(join(root, 'b/copy.txt'), 'utf8'), 'one');
  const copied = [...fake.commandsById.values()].at(-1)!.run;
  assert.equal(copied.cwd, '/');
});

test('a write that must not replace a file is refused when one is there, and leaves nothing beside it', async () => {
  const { sandbox, root } = await started();
  const files = sandbox.filesystem;
  await files.writeFile('/w/f.txt', 'first');

  await assert.rejects(files.writeFile('/w/f.txt', 'second', { overwrite: false }), FileExistsError);
  await files.writeFile('/w/g.txt', 'new', { overwrite: false });

  assert.equal(await readFile(join(root, 'w/f.txt'), 'utf8'), 'first');
  assert.equal(await readFile(join(root, 'w/g.txt'), 'utf8'), 'new');
  assert.deepEqual(
    (await files.readdir('/w')).map(entry => entry.name),
    ['f.txt', 'g.txt'],
  );
});

test('a write against a time the file no longer has is refused as stale', async () => {
  const { sandbox } = await started();
  const files = sandbox.filesystem;
  await files.writeFile('/s.txt', 'first');
  const seen = (await files.stat('/s.txt')).modifiedAt;

  await assert.rejects(
    files.writeFile('/s.txt', 'second', { expectedMtime: new Date(seen.getTime() - 5_000) }),
    StaleFileError,
  );
  await files.writeFile('/s.txt', 'second', { expectedMtime: seen });

  assert.equal(await files.readFile('/s.txt', { encoding: 'utf8' }), 'second');
});

test('appends race without losing one, and an append whose answer was lost is not made twice', async () => {
  const { fake, sandbox, root } = await started();
  const files = sandbox.filesystem;

  await files.appendFile('/log.txt', 'a');
  await Promise.all([files.appendFile('/log.txt', 'b'), files.appendFile('/log.txt', 'c')]);
  const text = await readFile(join(root, 'log.txt'), 'utf8');
  assert.equal(text.length, 3);
  assert.deepEqual([...text].sort(), ['a', 'b', 'c']);

  // The append command starts, its answer is lost, and it is sent again: the
  // install knows it by its id, so the bytes are added once.
  const start = fake.startCommand.bind(fake);
  let lost = true;
  fake.startCommand = async (id, command, run) => {
    const started = await start(id, command, run);
    if (lost && run.shell?.includes('>>')) {
      lost = false;
      throw new TransportError('the answer was lost');
    }
    return started;
  };
  await files.appendFile('/log.txt', 'd');
  assert.equal(lost, false);
  assert.equal((await readFile(join(root, 'log.txt'), 'utf8')).length, 4);
});

test('appends of the same bytes that race are each made, to a file that was not there', async () => {
  const { sandbox, root } = await started();
  const files = sandbox.filesystem;

  await Promise.all([files.appendFile('/new/log.txt', 'x'), files.appendFile('/new/log.txt', 'x')]);
  await Promise.all([files.appendFile('/new/log.txt', 'x'), files.appendFile('/new/log.txt', 'x')]);

  assert.equal(await readFile(join(root, 'new/log.txt'), 'utf8'), 'xxxx');
});

test('copies and moves that may not overwrite leave the target and the source as they were', async () => {
  const { sandbox, root } = await started();
  const files = sandbox.filesystem;
  await files.writeFile('/n/src.txt', 'source');
  await files.writeFile('/n/dest.txt', 'kept');
  await files.mkdir('/n/dir');

  await assert.rejects(files.copyFile('/n/src.txt', '/n/dest.txt', { overwrite: false }), FileExistsError);
  await assert.rejects(files.copyFile('/n/src.txt', '/n/dir', { overwrite: false }), FileExistsError);
  await assert.rejects(files.moveFile('/n/src.txt', '/n/dest.txt', { overwrite: false }), FileExistsError);
  await assert.rejects(files.moveFile('/n/dir', '/n/dest.txt', { overwrite: false }), FileExistsError);
  assert.equal(await readFile(join(root, 'n/dest.txt'), 'utf8'), 'kept');
  assert.equal(await readFile(join(root, 'n/src.txt'), 'utf8'), 'source');
  assert.ok((await stat(join(root, 'n/dir'))).isDirectory());

  await files.copyFile('/n/src.txt', '/n/copy.txt', { overwrite: false });
  await files.moveFile('/n/src.txt', '/n/moved.txt', { overwrite: false });
  assert.equal(await readFile(join(root, 'n/copy.txt'), 'utf8'), 'source');
  assert.equal(await readFile(join(root, 'n/moved.txt'), 'utf8'), 'source');
  assert.equal(await files.exists('/n/src.txt'), false);
});

test('a write with expectedMtime is refused when the file changes between the check and the write', async () => {
  const { fake, sandbox, root } = await started();
  const files = sandbox.filesystem;
  await files.writeFile('/race.txt', 'first');
  const seen = (await files.stat('/race.txt')).modifiedAt;

  // Another write lands just before this one reaches the guest.
  const write = fake.writeFile.bind(fake);
  let raced = false;
  fake.writeFile = async (id, path, bytes, options) => {
    if (!raced && options?.replaces !== undefined) {
      raced = true;
      await writeFile(join(root, 'race.txt'), 'other');
    }
    return write(id, path, bytes, options);
  };

  await assert.rejects(files.writeFile('/race.txt', 'second', { expectedMtime: seen }), StaleFileError);
  assert.equal(await readFile(join(root, 'race.txt'), 'utf8'), 'other');
});

test('writeFiles() makes the parents and writes each file whole, with its mode', async () => {
  const { sandbox, root } = await started({ workingDirectory: '/work' });

  await sandbox.writeFiles([
    { path: '/app/src/index.mjs', content: 'export {}' },
    { path: 'notes/a.txt', content: Buffer.from('a'), mode: 0o600 },
  ]);

  assert.equal(await readFile(join(root, 'app/src/index.mjs'), 'utf8'), 'export {}');
  assert.equal(await readFile(join(root, 'work/notes/a.txt'), 'utf8'), 'a');
  assert.equal((await stat(join(root, 'work/notes/a.txt'))).mode & 0o777, 0o600);
});

test('writeFiles() refuses a mode out of range before any call', async () => {
  const fake = new FakeInstall();
  installs.push(fake);
  const sandbox = sandboxOn(fake);

  await assert.rejects(sandbox.writeFiles([{ path: '/a', content: 'a', mode: 0o4755 }]), /mode/);
  assert.equal(fake.creates.length, 0);
});

test("writeFiles() that is aborted throws Mastra's abort error, and writes nothing after", async () => {
  const { sandbox, root } = await started();
  const abort = new AbortController();
  abort.abort();

  await assert.rejects(
    sandbox.writeFiles([{ path: '/a.txt', content: 'a' }], { abortSignal: abort.signal }),
    (error: unknown) => {
      assert.ok(error instanceof SandboxAbortError);
      assert.equal(error.code, 'ABORTED');
      return true;
    },
  );
  await assert.rejects(readFile(join(root, 'a.txt')));
});

test('the filesystem starts the sandbox, and resumes a stopped one, on first use', async () => {
  const fake = new FakeInstall();
  installs.push(fake);
  const sandbox = sandboxOn(fake);

  await sandbox.filesystem.writeFile('/f.txt', 'x');
  assert.equal(sandbox.status, 'running');
  await sandbox._stop();

  assert.equal(await sandbox.filesystem.readFile('/f.txt', { encoding: 'utf8' }), 'x');
  assert.equal(fake.count('resume'), 1);
  await writeFile(join(fake.rootOf(sandbox.sandboxId!), 'g.txt'), 'y');
  assert.equal(await sandbox.filesystem.exists('/g.txt'), true);
});
