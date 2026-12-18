// On a real install: a sandbox that nobody uses pauses after `pauseAfterMs`,
// and one that is used does not. Four kinds of use are held for three times
// that long, each in a sandbox of its own: requests to a port's public
// address from outside, a command whose output the adapter follows, one that
// prints nothing, and file calls. Each sandbox pauses once its use ends, which shows that the use was
// what held it. A sandbox whose own processes run, with nobody using it,
// pauses all the same.
import assert from 'node:assert/strict';

import { afterAll, describe, test } from 'vitest';

import { TEST_MS, client, sandbox, sh, skip, sweepOwnRun, untilPhase, webDomain } from '../../test/install';
import type { SaharaSandbox } from '../index';

afterAll(sweepOwnRun);

// Design, shapes: short enough that a test sees a pause, and many times the
// install's look at a sandbox's use, a tenth of this.
const PAUSE_AFTER_MS = 30_000;
// Design, shapes: use is held this long, three pause times, before it ends.
const USED_MS = 3 * PAUSE_AFTER_MS;
// Design, paces: how often a use is made, well inside the pause time.
const EVERY_MS = 5_000;

/** Make `use` every EVERY_MS for USED_MS, and fail if the sandbox leaves `ready` meanwhile. */
async function holdUsed(box: SaharaSandbox, use: () => Promise<void>): Promise<number> {
  const sandboxId = box.sandboxId!;
  const until = Date.now() + USED_MS;
  let uses = 0;
  while (Date.now() < until) {
    await use();
    uses += 1;
    const { phase } = await client().sandbox(sandboxId);
    assert.equal(phase, 'ready', `${sandboxId} was ${phase} after ${uses} uses, while it was used`);
    await new Promise(resolve => setTimeout(resolve, EVERY_MS));
  }
  return uses;
}

/** Wait for the sandbox to pause now that nobody uses it, and say how long it took. */
async function pausesUnused(box: SaharaSandbox): Promise<number> {
  const from = Date.now();
  await untilPhase(box.sandboxId!, 'paused');
  return Date.now() - from;
}

describe.concurrent('a sandbox pauses after pauseAfterMs unused, and not while it is used', () => {
  // They run at once, each in a sandbox of its own.
  test('one whose processes run, with nobody using it, pauses', { skip, timeout: TEST_MS }, async () => {
    const box = sandbox('idle-unused', { pauseAfterMs: PAUSE_AFTER_MS });
    try {
      await box._start();
      await sh(box, "nohup sh -c 'while :; do date >> /tmp/beat; sleep 1; done' >/dev/null 2>&1 &");
      const took = await pausesUnused(box);
      console.log(`unused: paused ${took} ms after its last call`);
      assert.ok(took >= PAUSE_AFTER_MS - EVERY_MS, `paused after ${took} ms`);
    } finally {
      await box._destroy();
    }
  });

  test(
    "requests to a port's public address keep it from pausing",
    { skip: skip || webDomain === undefined, timeout: TEST_MS },
    async () => {
      const box = sandbox('idle-port', { pauseAfterMs: PAUSE_AFTER_MS });
      try {
        await box._start();
        // Started by a command that ends at once, so that no read of the
        // adapter's is open, and only the requests use the sandbox.
        await sh(
          box,
          'mkdir -p /srv && echo served > /srv/index.html && (nohup python3 -m http.server 8080 --directory /srv >/dev/null 2>&1 &)',
        );
        await sh(box, 'until curl -fsS http://127.0.0.1:8080/ >/dev/null; do sleep 0.2; done');
        const url = await box.networking.getPortUrl(8080);
        assert.ok(url !== null);
        const fetched = async (): Promise<void> => {
          for (;;) {
            const answer = await fetch(url).catch(() => undefined);
            if (answer?.ok === true) {
              assert.equal((await answer.text()).trim(), 'served');
              return;
            }
            // Placeholder, paces: a new address is tried again until it serves.
            await new Promise(resolve => setTimeout(resolve, 1_000));
          }
        };
        await fetched();
        const uses = await holdUsed(box, fetched);
        console.log(`port: ready through ${uses} requests over ${USED_MS} ms`);
        console.log(`port: paused ${await pausesUnused(box)} ms after the last request`);
      } finally {
        await box._destroy();
      }
    },
  );

  test('a command whose output the adapter follows keeps it from pausing', { skip, timeout: TEST_MS }, async () => {
    const box = sandbox('idle-stream', { pauseAfterMs: PAUSE_AFTER_MS });
    try {
      await box._start();
      const ticker = await box.processes.spawn('while :; do echo tick; sleep 5; done');
      let seen = 0;
      const uses = await holdUsed(box, async () => {
        const ticks = ticker.stdout.split('\n').length - 1;
        assert.ok(ticks >= seen, 'the output went backwards');
        seen = ticks;
      });
      assert.ok(seen >= USED_MS / 5_000 - 2, `only ${seen} ticks were followed`);
      console.log(`stream: ready while ${seen} ticks were followed over ${uses} looks`);
      assert.equal(
        await ticker.kill(),
        true,
        `the ticker ended before it was killed: exit ${ticker.exitCode}, ${ticker.stderr}`,
      );
      await ticker.wait();
      console.log(`stream: paused ${await pausesUnused(box)} ms after the command was killed`);
    } finally {
      await box._destroy();
    }
  });

  test(
    'a command the adapter follows that prints nothing keeps it from pausing',
    { skip, timeout: TEST_MS },
    async () => {
      const box = sandbox('idle-quiet', { pauseAfterMs: PAUSE_AFTER_MS });
      try {
        await box._start();
        // A quiet build: the open read of its output is the use, and no byte moves.
        const quiet = await box.processes.spawn('sleep 100000');
        const uses = await holdUsed(box, async () => {
          assert.equal(quiet.exitCode, undefined);
          assert.equal(quiet.stdout, '');
        });
        console.log(`quiet: ready while a silent command was followed, over ${uses} looks`);
        assert.equal(await quiet.kill(), true);
        await quiet.wait();
        console.log(`quiet: paused ${await pausesUnused(box)} ms after the command was killed`);
      } finally {
        await box._destroy();
      }
    },
  );

  test('file calls keep it from pausing', { skip, timeout: TEST_MS }, async () => {
    const box = sandbox('idle-files', { pauseAfterMs: PAUSE_AFTER_MS });
    try {
      await box._start();
      let n = 0;
      const uses = await holdUsed(box, async () => {
        n += 1;
        await box.filesystem.writeFile('/tmp/idle.txt', String(n));
        assert.equal(await box.filesystem.readFile('/tmp/idle.txt', { encoding: 'utf-8' }), String(n));
      });
      console.log(`files: ready through ${uses} writes and reads over ${USED_MS} ms`);
      console.log(`files: paused ${await pausesUnused(box)} ms after the last call`);
    } finally {
      await box._destroy();
    }
  });
});
