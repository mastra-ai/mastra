// On a real install: what the adapter does where Mastra's other providers
// set the pattern. A reset boots from the checkpoint's disk alone; a sandbox
// pauses after ten minutes unused unless told otherwise, and says when its
// time to live ends; a stop or a close on an instance that never started
// acts on the sandbox an earlier one left; snapshot() of a paused sandbox
// takes nothing; a later instance reads an ended command whole; a sandbox
// that is gone fails a start that must reattach; and a command with no
// timeout of its own is bounded by commandTimeoutMs.
import assert from 'node:assert/strict';

import { SandboxError } from '@mastra/core/workspace';
import { afterAll, test } from 'vitest';

import { RUN_LABEL, TEST_MS, client, run, sandbox, sh, skip, sweepOwnRun, untilPhase } from '../../test/install';
import { DEFAULT_PAUSE_AFTER_MS } from '../index';

afterAll(sweepOwnRun);

test(
  "after a reset the next sandbox boots from the checkpoint's disk, with the files and without the processes",
  { skip, timeout: TEST_MS },
  async () => {
    const box = sandbox('reset');
    try {
      await box._start();
      const broken = box.sandboxId!;
      await sh(box, 'echo kept > /root/kept.txt');
      // A process the checkpoint holds, found again by its line: [1] keeps the
      // search's own line from matching.
      await box.processes.spawn('sleep 100123');
      await sh(box, "until grep -l '[1]00123' /proc/[0-9]*/cmdline >/dev/null 2>&1; do sleep 0.1; done");
      const snapshot = await box.takeCheckpoint();
      assert.equal(snapshot.memory, true);

      await box._reset();

      // The close is recorded when _reset() returns; the sandbox is closed once its host has stopped it.
      await untilPhase(broken, 'closed');
      await box._start();
      assert.notEqual(box.sandboxId, broken);
      assert.equal((await box.getInfo()).metadata?.['restoredFrom'], snapshot.id);
      assert.equal(await sh(box, 'cat /root/kept.txt'), 'kept');
      assert.equal(await sh(box, "grep -l '[1]00123' /proc/[0-9]*/cmdline 2>/dev/null | wc -l"), '0');
    } finally {
      await box._destroy();
    }
  },
);

test(
  'a sandbox made with no settings pauses after ten minutes unused, and one with a time to live says when it ends',
  { skip, timeout: TEST_MS },
  async () => {
    const plain = sandbox('default-pause');
    const timed = sandbox('ttl', { ttlMs: 3_600_000 });
    try {
      await plain._start();
      assert.equal((await client().sandbox(plain.sandboxId!)).pause_after_ms, DEFAULT_PAUSE_AFTER_MS);
      assert.equal((await plain.getInfo()).timeoutAt, undefined);

      const before = Date.now();
      await timed._start();
      const at = (await timed.getInfo()).timeoutAt;
      assert.ok(at !== undefined);
      // Measured, shapes: the install's clock and this one's agree to well
      // within a minute.
      assert.ok(Math.abs(at.getTime() - (before + 3_600_000)) < 60_000, `ends at ${at.toISOString()}`);
    } finally {
      await plain._destroy();
      await timed._destroy();
    }
  },
);

test(
  'stop() and destroy() on an instance that never started act on the sandbox an earlier one left',
  { skip, timeout: TEST_MS },
  async () => {
    const first = sandbox('left');
    try {
      await first._start();
      const left = first.sandboxId!;

      await sandbox('left')._stop();
      await untilPhase(left, 'paused');

      await sandbox('left').destroy();
      await untilPhase(left, 'closed');
    } finally {
      await first._destroy();
    }
  },
);

test(
  'snapshot() of a paused sandbox takes nothing and does not resume it; takeCheckpoint() does',
  { skip, timeout: TEST_MS },
  async () => {
    const labels = { 'mastra-case': `${run}-snapshot-paused` };
    const box = sandbox('snapshot-paused', { labels });
    try {
      await box._start();
      const sandboxId = box.sandboxId!;
      await box._stop();
      await untilPhase(sandboxId, 'paused');

      await box.snapshot();

      assert.equal((await client().sandbox(sandboxId)).phase, 'paused');
      let taken = 0;
      for await (const _ of client().snapshots({ labels: { ...labels, [RUN_LABEL]: run } })) {
        taken += 1;
      }
      assert.equal(taken, 0);

      const snapshot = await box.takeCheckpoint();
      assert.equal(snapshot.state, 'ready');
      assert.equal(box.status, 'running');
    } finally {
      await box._destroy();
    }
  },
);

test(
  'a later instance takes up a command that ended, with its exit code and output',
  { skip, timeout: TEST_MS },
  async () => {
    const first = sandbox('ended');
    try {
      await first._start();
      const command = await first.processes.spawn('echo done-123; exit 3');
      assert.equal((await command.wait()).exitCode, 3);

      const later = sandbox('ended');
      await later._start();
      const handle = await later.processes.get(command.pid);

      assert.ok(handle !== undefined);
      assert.equal(handle.exitCode, 3);
      assert.equal(handle.stdout, 'done-123\n');
    } finally {
      await first._destroy();
    }
  },
);

test(
  'a start that must reattach to a sandbox that is closed fails with SANDBOX_REATTACH_FAILED',
  { skip, timeout: TEST_MS },
  async () => {
    const gone = sandbox('reattach-gone');
    await gone._start();
    const sandboxId = gone.sandboxId!;
    await gone._destroy();

    const again = sandbox('reattach-again', { sandboxId, reattach: 'required' });
    await assert.rejects(again._start(), (error: unknown) => {
      assert.ok(error instanceof SandboxError, String(error));
      assert.equal(error.code, 'SANDBOX_REATTACH_FAILED');
      return true;
    });
    assert.equal(again.sandboxId, undefined);
  },
);

test(
  'commandTimeoutMs ends a command that names no timeout of its own, with exit code 124',
  { skip, timeout: TEST_MS },
  async () => {
    const box = sandbox('command-timeout', { commandTimeoutMs: 2_000 });
    try {
      await box._start();
      const began = Date.now();
      const result = await box.executeCommand!('sleep', ['60']);
      assert.equal(result.exitCode, 124);
      assert.ok(Date.now() - began < 30_000, `it ran ${Date.now() - began} ms`);
    } finally {
      await box._destroy();
    }
  },
);
