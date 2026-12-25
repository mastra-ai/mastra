// On a real install: the native filesystem, writeFiles() and large output.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

import { FileNotFoundError, IsDirectoryError } from '@mastra/core/workspace';
import { afterAll, test } from 'vitest';

import { TEST_MS, sandbox, sh, skip, sweepOwnRun } from '../../test/install';

afterAll(sweepOwnRun);

test(
  'files are written, read, listed and deleted through the file API, and agree with the shell',
  { skip, timeout: TEST_MS },
  async () => {
    const box = sandbox('files');
    try {
      await box._start();
      const files = box.filesystem;
      // Design, shapes: several MiB, so that a file crosses more than one frame.
      const bytes = randomBytes(5 * 1024 * 1024);

      await files.writeFile('/root/work/a/blob.bin', bytes);
      await files.writeFile('/root/work/a/note.txt', 'hello');
      await files.appendFile('/root/work/a/note.txt', ' world');

      assert.deepEqual(await files.readFile('/root/work/a/blob.bin'), bytes);
      assert.equal(
        await sh(box, "sha256sum /root/work/a/blob.bin | cut -d' ' -f1"),
        createHash('sha256').update(bytes).digest('hex'),
      );
      assert.equal(await files.readFile('/root/work/a/note.txt', { encoding: 'utf8' }), 'hello world');
      assert.deepEqual((await files.readdir('/root/work/a')).map(entry => entry.name).sort(), ['blob.bin', 'note.txt']);
      assert.equal((await files.stat('/root/work/a/blob.bin')).size, bytes.length);
      await assert.rejects(files.readFile('/root/work/a'), IsDirectoryError);
      await assert.rejects(files.readFile('/root/work/nothing'), FileNotFoundError);

      await files.copyFile('/root/work/a', '/root/work/b', { recursive: true });
      await files.moveFile('/root/work/b/note.txt', '/root/work/c.txt');
      assert.equal(await sh(box, 'cat /root/work/c.txt'), 'hello world');
      await files.rmdir('/root/work/a', { recursive: true });
      assert.equal(await files.exists('/root/work/a'), false);
      assert.deepEqual((await files.readdir('/root/work', { recursive: true })).map(entry => entry.name).sort(), [
        'b',
        'b/blob.bin',
        'c.txt',
      ]);
    } finally {
      await box._destroy();
    }
  },
);

test(
  'writeFiles() writes a batch with modes, relative paths under the working directory',
  { skip, timeout: TEST_MS },
  async () => {
    const box = sandbox('write-files', { workingDirectory: '/root/app' });
    try {
      await box._start();

      await box.writeFiles([
        { path: 'src/index.mjs', content: 'export {}' },
        { path: '/root/app/run.sh', content: '#!/bin/sh\necho ran\n', mode: 0o755 },
      ]);

      assert.equal(await sh(box, 'cat /root/app/src/index.mjs'), 'export {}');
      assert.equal(await sh(box, '/root/app/run.sh'), 'ran');
    } finally {
      await box._destroy();
    }
  },
);

test(
  "a command's large output arrives whole, and its env and working directory are its own",
  { skip, timeout: TEST_MS },
  async () => {
    const box = sandbox('output', { env: { FROM: 'sandbox' } });
    try {
      await box._start();

      // Derived, shapes: 6 MB, more than one read holds and less than the
      // 8 MiB of a stream a guest keeps (sahara-engine's host settings), so that
      // none of it may be dropped before it is read.
      const line = 'head -c 4500000 /dev/zero | base64 -w 0';
      const whole = await box.executeCommand!('sh', ['-c', line], { maxRetainedBytes: Infinity });
      assert.equal(whole.exitCode, 0);
      assert.equal(whole.stdout.length, 6_000_000);
      assert.equal(whole.stdoutTruncated, false);

      // Mastra keeps the newest MiB of a command's output unless told to keep
      // more (Contract, shapes: DEFAULT_MAX_RETAINED_PROCESS_OUTPUT_BYTES of
      // @mastra/core), and says how much it let go.
      const kept = await box.executeCommand!('sh', ['-c', line]);
      assert.equal(kept.exitCode, 0);
      assert.equal(kept.stdout.length, 1024 * 1024);
      assert.equal(kept.stdoutTruncated, true);
      assert.equal(kept.stdoutDroppedBytes, 6_000_000 - 1024 * 1024);

      const where = await box.executeCommand!('sh', ['-c', 'echo $FROM $ONLY; pwd'], {
        cwd: '/tmp',
        env: { ONLY: 'here' },
      });
      assert.equal(where.stdout, 'sandbox here\n/tmp\n');

      const limited = await box.executeCommand!('sleep', ['30'], { timeout: 1_000 });
      assert.equal(limited.success, false);
      assert.equal(limited.exitCode, 124);
    } finally {
      await box._destroy();
    }
  },
);
