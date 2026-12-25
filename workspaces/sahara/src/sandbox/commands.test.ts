// Commands and background processes, against a fake install.
import assert from 'node:assert/strict';

import { afterAll, test } from 'vitest';

import { FakeInstall, eventually, sandboxOn } from '../../test/fake-install';
import type { FakeCommand } from '../../test/fake-install';
import type { SaharaProcessManager } from '../index';

const installs: FakeInstall[] = [];
function install(): FakeInstall {
  const made = new FakeInstall();
  installs.push(made);
  return made;
}
afterAll(() => {
  for (const made of installs) {
    made.dispose();
  }
});

function last(fake: FakeInstall): FakeCommand {
  return [...fake.commandsById.values()].at(-1)!;
}

test('a command is started with the merged env, the working directory, the time limit and stdin', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake, { env: { BASE: '1', SHARED: 'sandbox' }, workingDirectory: '/work' });
  await sandbox._start();

  const handle = await sandbox.processes.spawn('echo hi', { env: { SHARED: 'spawn' }, timeout: 5_000 });
  await handle.wait();

  const run = fake.commandsById.get(handle.pid)!.run;
  assert.equal(run.shell, 'echo hi');
  assert.deepEqual(run.env, { BASE: '1', SHARED: 'spawn' });
  assert.equal(run.cwd, '/work');
  assert.equal(run.time_limit_ms, 5_000);
  assert.equal(run.stdin, true);
  assert.equal(run.boot, 1);
});

test('executeCommand() runs its line with stdin closed, and a cwd and env of its own', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  const result = await sandbox.executeCommand!('echo', ['hello'], { cwd: '/tmp', env: { ONLY: 'here' } });

  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'hello\n');
  const run = last(fake).run;
  assert.equal(run.shell, 'echo hello');
  assert.equal(run.stdin, false);
  assert.equal(run.cwd, '/tmp');
  assert.deepEqual(run.env, { ONLY: 'here' });
});

test('output streams in order, and characters split between reads are whole', async () => {
  const fake = install();
  const bytes = new TextEncoder().encode('héllo wörld\n');
  fake.script = command => {
    for (let i = 0; i < bytes.length; i += 1) {
      command.write('stdout', bytes.subarray(i, i + 1));
    }
    command.end('exited', { exitCode: 0 });
  };
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const chunks: string[] = [];

  const handle = await sandbox.processes.spawn('print', { onStdout: data => chunks.push(data) });
  const result = await handle.wait();

  assert.equal(result.stdout, 'héllo wörld\n');
  assert.equal(chunks.join(''), 'héllo wörld\n');
});

test('a read that is cut is taken up where it stopped', async () => {
  const fake = install();
  fake.cutReadsAfter = 1;
  fake.script = command => {
    for (const line of ['one\n', 'two\n', 'three\n']) {
      command.write('stdout', line);
    }
    command.end('exited', { exitCode: 0 });
  };
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  const result = await (await sandbox.processes.spawn('print')).wait();

  assert.equal(result.stdout, 'one\ntwo\nthree\n');
});

test('a quiet command is followed through cuts of its reads that span more than the patience', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  // Prints nothing on its standard error, and a little on its output.
  const handle = await sandbox.processes.spawn('tick');
  const command = last(fake);
  // A gateway that is leaving cuts every open read, several times, over
  // more than the client's patience; each read opened again goes on.
  const until = Date.now() + 3 * fake.patienceMs;
  let cuts = 0;
  while (Date.now() < until) {
    command.write('stdout', 'tick\n');
    await new Promise(resolve => setTimeout(resolve, 300));
    fake.cutOpenReads();
    cuts += 1;
  }
  assert.ok(cuts >= 3);
  assert.equal(handle.exitCode, undefined, `the handle ended while its command ran: ${handle.stderr}`);
  assert.equal(await handle.kill(), true);
  const result = await handle.wait();
  assert.equal(result.killed, true);
  assert.equal(result.stdout, 'tick\n'.repeat(cuts));
});

for (const [name, end, exitCode, timedOut] of [
  ['exited 42', { state: 'exited', exitCode: 42 }, 42, false],
  ['signalled', { state: 'signalled', signal: 15 }, 143, false],
  ['timed out', { state: 'timed_out' }, 124, true],
  ['failed', { state: 'failed', failure: 'no such directory' }, 127, false],
  ['lost', { state: 'lost' }, 255, false],
] as const) {
  test(`an end that ${name} is the exit code ${exitCode}`, async () => {
    const fake = install();
    const { state, ...how } = end;
    fake.script = command => command.end(state, how);
    const sandbox = sandboxOn(fake);
    await sandbox._start();

    const result = await (await sandbox.processes.spawn('anything')).wait();

    assert.equal(result.exitCode, exitCode);
    assert.equal(result.success, false);
    assert.equal(result.timedOut === true, timedOut);
    if (end.state === 'failed') {
      assert.match(result.stderr, /no such directory/);
    }
  });
}

test('exitCode is set once the output has all arrived, without a wait', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  const handle = await sandbox.processes.spawn('echo done');
  await eventually(() => handle.exitCode !== undefined);

  assert.equal(handle.exitCode, 0);
  assert.equal(handle.stdout, 'done\n');
});

test('kill() signals the command, and is false once it has ended', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  const running = await sandbox.processes.spawn('sleep 60');
  assert.equal(await running.kill(), true);
  const killed = await running.wait();

  assert.equal(killed.success, false);
  assert.equal(killed.killed, true);
  assert.equal(fake.count(`signal ${running.pid} kill`), 1);
  assert.equal(await running.kill(), false);
});

test('an abort signal kills the command', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const controller = new AbortController();
  controller.abort();

  const handle = await sandbox.processes.spawn('sleep 60', { abortSignal: controller.signal });

  assert.equal((await handle.wait()).success, false);
});

test('stdin is written at the offsets where each write ended, then closed', async () => {
  const fake = install();
  fake.script = command => {
    void (async () => {
      while (command.state === 'running') {
        await command.changes.next();
        if (command.stdinClosed && command.state === 'running') {
          command.write('stdout', command.stdin);
          command.end('exited', { exitCode: 0 });
        }
      }
    })();
  };
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  const handle = await sandbox.processes.spawn('cat');
  await Promise.all([handle.sendStdin('one '), handle.sendStdin('two ')]);
  await handle.sendStdin('three');
  await handle.closeStdin();

  assert.equal((await handle.wait()).stdout, 'one two three');
});

test('sendStdin() to a command that has ended throws', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  const handle = await sandbox.processes.spawn('echo done');
  await handle.wait();

  await assert.rejects(handle.sendStdin('late'));
});

test('a command to a sandbox closed outside the adapter runs in a new one', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const before = sandbox.sandboxId!;
  await fake.close(before);

  const result = await sandbox.executeCommand!('echo', ['recovered']);

  assert.equal(result.stdout, 'recovered\n');
  assert.notEqual(sandbox.sandboxId, before);
  assert.equal(sandbox.status, 'running');
});

test('list() names what this instance started, running and ended', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  const running = await sandbox.processes.spawn('sleep 60');
  const ended = await sandbox.processes.spawn('echo done');
  await ended.wait();
  const list = await sandbox.processes.list();

  assert.deepEqual(
    list.find(info => info.pid === running.pid),
    { pid: running.pid, command: 'sleep 60', running: true },
  );
  assert.deepEqual(
    list.find(info => info.pid === ended.pid),
    { pid: ended.pid, command: 'echo done', running: false, exitCode: 0 },
  );
  await running.kill();
});

test('a later instance with the same id lists a command an earlier one started, and takes it up by its id', async () => {
  const fake = install();
  fake.script = command => command.write('stdout', 'first part\n');
  const first = sandboxOn(fake);
  await first._start();
  const started = await first.processes.spawn('server');
  await eventually(() => started.stdout === 'first part\n');

  const second = sandboxOn(fake);
  await second._start();
  const listed = await second.processes.list();
  assert.deepEqual(listed, [{ pid: started.pid, running: true }]);

  const handle = await second.processes.get(started.pid);
  assert.ok(handle !== undefined);
  const command = fake.commandsById.get(started.pid)!;
  command.write('stdout', 'second part\n');
  command.end('exited', { exitCode: 0 });
  const result = await handle.wait();

  assert.equal(result.stdout, 'first part\nsecond part\n');
  assert.equal(result.exitCode, 0);
  // The instance that started it learns the same end.
  assert.equal((await started.wait()).exitCode, 0);
});

test('get() of a command another instance started, which has ended, says how it ended and holds its output', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();
  const started = await first.processes.spawn('echo done');
  await started.wait();

  const second = sandboxOn(fake);
  await second._start();
  const handle = await second.processes.get(started.pid);

  assert.ok(handle !== undefined);
  assert.equal(handle.exitCode, 0);
  assert.equal(handle.stdout, 'done\n');
});

test("get() of an id that is no command's is undefined", async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  assert.equal(await sandbox.processes.get('99999'), undefined);
});

test('a command that was read after it ended, and released, is not listed or taken up again', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const processes: SaharaProcessManager = sandbox.processes;

  const handle = await processes.spawn('echo done');
  await handle.wait();
  assert.ok((await processes.get(handle.pid)) !== undefined);

  assert.equal(await processes.get(handle.pid), undefined);
  assert.equal(
    (await processes.list()).some(info => info.pid === handle.pid),
    false,
  );
});

test('a kill whose signal did not reach a command that runs on throws, and the command is not counted as killed', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const handle = await sandbox.processes.spawn('server');
  const signal = fake.signal.bind(fake);
  fake.signal = async () => {
    throw new Error('the request was not sent');
  };

  await assert.rejects(handle.kill(), /not sent/);
  fake.signal = signal;
  fake.commandsById.get(handle.pid)!.end('exited', { exitCode: 0 });
  const result = await handle.wait();

  assert.equal(result.success, true);
  assert.equal(result.killed, undefined);
});

test('a kill whose answer was lost, after the signal ended the command, counts as a kill', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const handle = await sandbox.processes.spawn('server');
  const signal = fake.signal.bind(fake);
  fake.signal = async (...args) => {
    await signal(...args);
    throw new Error('the answer was lost');
  };

  assert.equal(await handle.kill(), true);
  const result = await handle.wait();
  assert.equal(result.killed, true);
  assert.equal(result.success, false);
});

test('closeStdin() that fails can be made again, and the second sends the end of input', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const handle = await sandbox.processes.spawn('cat');
  const input = fake.input.bind(fake);
  let fail = true;
  fake.input = async (...args) => {
    if (fail) {
      fail = false;
      throw new Error('the request was not sent');
    }
    return input(...args);
  };

  await assert.rejects(handle.closeStdin(), /not sent/);
  await Promise.all([handle.closeStdin(), handle.closeStdin()]);

  assert.equal(fake.commandsById.get(handle.pid)!.stdinClosed, true);
});

test('get() at once for one command makes one handle', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();
  const started = await first.processes.spawn('server');

  const second = sandboxOn(fake);
  await second._start();
  const [a, b] = await Promise.all([second.processes.get(started.pid), second.processes.get(started.pid)]);

  assert.ok(a !== undefined);
  assert.equal(a, b);
});

test('get() of an ended command whose early output the guest discarded reports it as dropped', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();
  const started = await first.processes.spawn('echo done');
  await started.wait();
  const command = fake.command.bind(fake);
  fake.command = async (...args) => {
    const found = await command(...args);
    return { ...found, stdout: { ...found.stdout, kept_from: 2 } };
  };

  const second = sandboxOn(fake);
  await second._start();
  const handle = await second.processes.get(started.pid);

  assert.ok(handle !== undefined);
  const result = await handle.wait();
  assert.equal(result.stdout, 'ne\n');
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stdoutDroppedBytes, 2);
});

test('stop() while a spawn is on its way leaves the sandbox paused, with no read of the new command open', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const startCommand = fake.startCommand.bind(fake);
  let release!: () => void;
  const held = new Promise<void>(resolve => (release = resolve));
  fake.startCommand = async (...args) => {
    await held;
    return startCommand(...args);
  };

  const spawning = sandbox.processes.spawn('server');
  const stopping = sandbox.stop();
  release();
  const [handle] = await Promise.all([spawning, stopping]);

  const id = sandbox.connection().sandboxId;
  assert.equal(fake.pauses.at(-1)?.readsOpen, 0);
  assert.equal(fake.readsOpen(id), 0);
  assert.equal(handle.exitCode, undefined);
});
