// On a real install: stop() pauses the sandbox with its processes kept, and
// start() resumes the same sandbox with them still running.
import assert from 'node:assert/strict';

import { afterAll, test } from 'vitest';

import { TEST_MS, client, sandbox, sh, skip, sweepOwnRun, untilPhase } from '../../test/install';

afterAll(sweepOwnRun);

// A process that keeps a count in its memory and writes it out, so that one
// that started again would count from 1.
const COUNTER =
  'n=0; echo $$ > /tmp/counter.pid; while :; do n=$((n+1)); echo $n > /tmp/counter.n.tmp; mv -f /tmp/counter.n.tmp /tmp/counter.n; echo $n; sleep 0.2; done';

test(
  'stop() pauses the sandbox and kills nothing; start() resumes it, and the process counts on',
  { skip, timeout: TEST_MS },
  async () => {
    const box = sandbox('pause');
    try {
      await box._start();
      const sandboxId = box.sandboxId!;
      const counter = await box.processes.spawn(COUNTER);
      await sh(box, 'while [ ! -s /tmp/counter.n ] || [ $(cat /tmp/counter.n) -lt 3 ]; do sleep 0.1; done');
      const pid = await sh(box, 'cat /tmp/counter.pid');
      const before = Number(await sh(box, 'cat /tmp/counter.n'));

      await box._stop();

      assert.equal(box.status, 'stopped');
      await untilPhase(sandboxId, 'paused');
      // Nothing the adapter does resumes it while it is stopped.
      await new Promise(resolve => setTimeout(resolve, 3_000));
      assert.equal((await client().sandbox(sandboxId)).phase, 'paused');

      await box._start();

      assert.equal(box.sandboxId, sandboxId);
      assert.equal(await sh(box, 'cat /tmp/counter.pid'), pid);
      await sh(box, `kill -0 ${pid}`);
      const now = Number(await sh(box, `sleep 1; cat /tmp/counter.n`));
      assert.ok(now > before, `the count went from ${before} to ${now}`);

      assert.equal(await counter.kill(), true);
      const result = await counter.wait();
      assert.equal(result.killed, true);
      // The handle followed the output across the pause, in order and with no gap.
      const counted = result.stdout.trim().split('\n').map(Number);
      assert.deepEqual(
        counted,
        counted.map((_, i) => i + 1),
      );
      assert.ok(counted.length >= now);
    } finally {
      await box._destroy();
    }
  },
);

test(
  'a command to a sandbox the install paused resumes it, and the process it held is still running',
  { skip, timeout: TEST_MS },
  async () => {
    const box = sandbox('paused-by-install');
    try {
      await box._start();
      const sandboxId = box.sandboxId!;
      const counter = await box.processes.spawn(COUNTER);
      await sh(box, 'while [ ! -s /tmp/counter.pid ]; do sleep 0.1; done');
      const pid = await sh(box, 'cat /tmp/counter.pid');

      // Paused behind the adapter's back. The adapter follows the counter's
      // output, so it may resume the sandbox again at once: what is held is that
      // the pause was taken and the process outlives it.
      assert.equal((await client().pause(sandboxId)).changed, true);

      assert.equal(await sh(box, 'cat /tmp/counter.pid'), pid);
      await sh(box, `kill -0 ${pid}`);
      assert.equal(counter.exitCode, undefined);
    } finally {
      await box._destroy();
    }
  },
);

test('a sandbox stopped and started again many times keeps its process', { skip, timeout: TEST_MS }, async () => {
  const box = sandbox('cycles');
  try {
    await box._start();
    await box.processes.spawn(COUNTER);
    await sh(box, 'while [ ! -s /tmp/counter.pid ]; do sleep 0.1; done');
    const pid = await sh(box, 'cat /tmp/counter.pid');

    // Design, shapes: enough cycles that a leak of reads or of handles shows.
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await box._stop();
      await box._start();
      await sh(box, `kill -0 ${pid}`);
    }
  } finally {
    await box._destroy();
  }
});
