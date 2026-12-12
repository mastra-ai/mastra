// On a real install: a checkpoint keeps the disk and the running processes,
// and a fork from it goes on with them.
import assert from 'node:assert/strict';

import { ApiError } from '@sahara-sh/client';
import { afterAll, test } from 'vitest';

import { RUN_LABEL, TEST_MS, client, run, sandbox, sh, skip, sweepOwnRun } from '../../test/install';

afterAll(sweepOwnRun);

const COUNTER =
  'n=0; echo $$ > /tmp/counter.pid; while :; do n=$((n+1)); echo $n > /tmp/counter.n.tmp; mv -f /tmp/counter.n.tmp /tmp/counter.n; echo $n; sleep 0.2; done';

test(
  'a fork of a checkpoint goes on with the processes and the disk, and the source runs on',
  { skip, timeout: TEST_MS },
  async () => {
    const source = sandbox('source');
    const fork = source.clone({ id: `${run}-fork`, seedCheckpointName: source.checkpointName });
    try {
      await source._start();
      await sh(source, 'echo kept > /root/kept.txt');
      const counter = await source.processes.spawn(COUNTER);
      await sh(source, 'while [ ! -s /tmp/counter.n ] || [ $(cat /tmp/counter.n) -lt 3 ]; do sleep 0.1; done');
      const pid = await sh(source, 'cat /tmp/counter.pid');

      const snapshot = await source.takeCheckpoint();

      assert.equal(snapshot.state, 'ready');
      assert.equal(snapshot.memory, true);
      assert.equal(snapshot.labels?.[RUN_LABEL], run);
      await sh(source, `kill -0 ${pid}`);

      await fork._start();

      assert.notEqual(fork.sandboxId, source.sandboxId);
      assert.equal((await fork.getInfo()).metadata?.['restoredFrom'], snapshot.id);
      assert.equal(await sh(fork, 'cat /root/kept.txt'), 'kept');
      // The same process, counting on from where the snapshot held it.
      assert.equal(await sh(fork, 'cat /tmp/counter.pid'), pid);
      const at = Number(await sh(fork, 'cat /tmp/counter.n'));
      const later = Number(await sh(fork, 'sleep 1; cat /tmp/counter.n'));
      assert.ok(later > at, `the fork's count went from ${at} to ${later}`);
      // The fork lists it, and follows its output from the start.
      const listed = await fork.processes.list();
      assert.ok(listed.some(info => info.pid === counter.pid && info.running));
      const adopted = await fork.processes.get(counter.pid);
      assert.ok(adopted !== undefined);
      await adopted.kill();
      const result = await adopted.wait();
      assert.ok(result.stdout.startsWith('1\n2\n3\n'));
      // Killing the fork's copy leaves the source's running.
      await sh(source, `kill -0 ${pid}`);
    } finally {
      await fork._destroy();
      await source._destroy();
    }
  },
);

test(
  'a sandbox with no running one goes on from its own newest checkpoint, and the older is deleted',
  { skip, timeout: TEST_MS },
  async () => {
    const first = sandbox('resume');
    const second = sandbox('resume');
    try {
      await first._start();
      await sh(first, 'echo one > /root/v.txt');
      const older = await first.takeCheckpoint();
      await sh(first, 'echo two > /root/v.txt');
      const newer = await first.takeCheckpoint();
      await first._destroy();

      await second._start();

      assert.notEqual(second.sandboxId, first.sandboxId);
      assert.equal((await second.getInfo()).metadata?.['restoredFrom'], newer.id);
      assert.equal(await sh(second, 'cat /root/v.txt'), 'two');
      await assert.rejects(
        client().snapshot(older.id),
        error => error instanceof ApiError && error.kind === 'not_found',
      );
    } finally {
      await second._destroy();
      await first._destroy();
    }
  },
);
