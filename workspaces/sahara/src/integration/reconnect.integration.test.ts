// On a real install: a later instance with the same id reconnects to the same
// sandbox, and takes up a process an earlier one started.
import assert from 'node:assert/strict';

import { afterAll, test } from 'vitest';

import { TEST_MS, sandbox, sh, skip, sweepOwnRun } from '../../test/install';

afterAll(sweepOwnRun);

test(
  'a later instance reconnects by id, lists the process an earlier one started and follows it to its end',
  { skip, timeout: TEST_MS },
  async () => {
    const first = sandbox('reconnect');
    const second = sandbox('reconnect');
    try {
      await first._start();
      const started = await first.processes.spawn(
        'echo first; while [ ! -e /tmp/go ]; do sleep 0.1; done; echo second',
      );
      await sh(first, 'true');

      assert.deepEqual(await second._start(), { outcome: 'connected' });
      assert.equal(second.sandboxId, first.sandboxId);
      assert.ok((await second.processes.list()).some(info => info.pid === started.pid && info.running));
      const handle = await second.processes.get(started.pid);
      assert.ok(handle !== undefined);
      await sh(second, 'touch /tmp/go');
      const result = await handle.wait();
      assert.equal(result.stdout, 'first\nsecond\n');
      assert.equal(result.exitCode, 0);

      // Another logical id, given the Sahara id, reattaches to the same sandbox.
      const other = sandbox('reconnect-by-id', { sandboxId: first.sandboxId! });
      assert.deepEqual(await other._start(), { outcome: 'connected' });
      assert.equal(other.sandboxId, first.sandboxId);
    } finally {
      await first._destroy();
    }
  },
);
