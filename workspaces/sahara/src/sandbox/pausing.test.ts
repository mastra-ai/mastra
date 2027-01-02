// Pausing on stop(), with processes kept, and calls to a sandbox that resumes
// for longer than the client's patience, against a fake install.
import assert from 'node:assert/strict';

import { TransportError } from '@sahara-sh/client';
import { afterAll, test } from 'vitest';

import { FakeInstall, apiError, eventually, sandboxOn } from '../../test/fake-install';

const installs: FakeInstall[] = [];
function install(options: { patienceMs?: number } = {}): FakeInstall {
  const made = new FakeInstall(options);
  installs.push(made);
  return made;
}
afterAll(() => {
  for (const made of installs) {
    made.dispose();
  }
});

test('stop() kills nothing, and lets go of the reads it follows before it pauses', async () => {
  const fake = install();
  fake.script = command => command.write('stdout', 'listening\n');
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const sandboxId = sandbox.sandboxId!;
  const server = await sandbox.processes.spawn('server');
  await eventually(() => server.stdout === 'listening\n');
  assert.equal(fake.readsOpen(sandboxId), 2);

  await sandbox._stop();

  assert.equal(fake.count('signal'), 0);
  assert.deepEqual(fake.pauses, [{ id: sandboxId, readsOpen: 0 }]);
  assert.equal(fake.commandsById.get(server.pid)!.state, 'running');
  assert.equal(server.exitCode, undefined);
  // Nothing resumes it while it is stopped.
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fake.sandboxesById.get(sandboxId)!.phase, 'paused');
  assert.equal(fake.count('resume'), 0);
});

test('after start(), a process that ran across a pause is followed again from where it was', async () => {
  const fake = install();
  fake.script = command => command.write('stdout', 'before\n');
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const server = await sandbox.processes.spawn('server');
  await eventually(() => server.stdout === 'before\n');
  await sandbox._stop();

  await sandbox._start();
  const command = fake.commandsById.get(server.pid)!;
  command.write('stdout', 'after\n');
  command.end('exited', { exitCode: 0 });
  const result = await server.wait();

  assert.equal(result.stdout, 'before\nafter\n');
  assert.equal(result.exitCode, 0);
  // The output was read again from its offset, not from the start.
  assert.ok(fake.calls.includes(`output ${server.pid} stdout 7`));
});

test("a wait begun before stop() goes on to the command's end after the next start", async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const server = await sandbox.processes.spawn('server');
  const waited = server.wait();
  await sandbox._stop();

  await sandbox._start();
  fake.commandsById.get(server.pid)!.end('exited', { exitCode: 3 });

  assert.equal((await waited).exitCode, 3);
});

test('kill() of a process of a stopped sandbox starts the sandbox again to reach it', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const server = await sandbox.processes.spawn('server');
  await sandbox._stop();

  assert.equal(await server.kill(), true);

  assert.equal(sandbox.status, 'running');
  assert.equal((await server.wait()).killed, true);
});

test('a command to a stopped sandbox starts it again, resuming it', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  await sandbox._stop();

  const result = await sandbox.executeCommand!('echo', ['awake']);

  assert.equal(result.stdout, 'awake\n');
  assert.equal(sandbox.status, 'running');
  assert.equal(fake.count('resume'), 1);
});

test("a resume that takes longer than the client's patience is waited out, not failed", async () => {
  const fake = install({ patienceMs: 20 });
  fake.resumeMs = 120;
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  await sandbox._stop();

  await sandbox._start();

  assert.equal(sandbox.status, 'running');
  assert.equal(fake.sandboxesById.get(sandbox.sandboxId!)!.phase, 'ready');
});

test('a command to a sandbox that the install paused for being idle waits out a long resume', async () => {
  const fake = install({ patienceMs: 20 });
  fake.resumeMs = 120;
  const sandbox = sandboxOn(fake, { pauseAfterMs: 60_000 });
  await sandbox._start();
  // Paused by the install while the adapter holds it running.
  await fake.pause(sandbox.sandboxId!);
  assert.equal(sandbox.status, 'running');

  const result = await sandbox.executeCommand!('echo', ['resumed']);

  assert.equal(result.stdout, 'resumed\n');
  assert.equal(fake.count('resume'), 1);
});

test('readyTimeoutMs bounds a resume that does not end', async () => {
  const fake = install({ patienceMs: 20 });
  fake.resumeMs = 60_000;
  const sandbox = sandboxOn(fake, { readyTimeoutMs: 100 });
  await sandbox._start();
  await sandbox._stop();

  await assert.rejects(sandbox._start(), /not ready|did not answer/);
});

test('a call held while the sandbox starts is not cut short once the sandbox runs', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake, { readyTimeoutMs: 150 });
  await sandbox._start();
  const id = sandbox.sandboxId!;
  const box = fake.sandboxesById.get(id)!;

  let tries = 0;
  const answer = await sandbox.reach(async () => {
    tries += 1;
    if (tries === 1) {
      // No answer, and the sandbox is starting again: it runs 20 ms later.
      box.phase = 'starting';
      setTimeout(() => {
        box.phase = 'ready';
      }, 20);
      throw new TransportError('no answer');
    }
    // Running guest work that outlasts readyTimeoutMs.
    await new Promise(resolve => setTimeout(resolve, 300));
    return 'done';
  });

  assert.equal(answer, 'done');
  assert.equal(tries, 2);
});

test('a call the install says to send again later is sent again after the wait it named', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const pause = fake.pause.bind(fake);
  const sent: number[] = [];
  fake.pause = async id => {
    sent.push(Date.now());
    if (sent.length === 1) {
      throw apiError('not_ready', 'not_ready', 300);
    }
    return pause(id);
  };

  await sandbox._stop();

  assert.equal(sent.length, 2);
  assert.ok(sent[1]! - sent[0]! >= 290, `sent again after ${sent[1]! - sent[0]!} ms`);
  assert.equal(fake.sandboxesById.get(sandbox.sandboxId!)!.phase, 'paused');
});

test('destroy() of a stopped sandbox ends what it followed, as lost', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const server = await sandbox.processes.spawn('server');
  const waited = server.wait();
  await sandbox._stop();

  await sandbox._destroy();

  const result = await waited;
  assert.equal(result.exitCode, 255);
  assert.match(result.stderr, /closed/);
});
