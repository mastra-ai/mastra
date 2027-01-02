// Checkpoints: snapshot() keeps the disk and the processes, and a sandbox with
// no running one to reconnect to goes on from the newest, against a fake install.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterAll, test } from 'vitest';

import { FakeInstall, eventually, sandboxOn, sleep } from '../../test/fake-install';
import { CHECKPOINT_LABEL, TAKEN_LABEL } from '../index';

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

test('snapshot() keeps the sandbox as its checkpoint, and the sandbox runs on', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake, { labels: { run: 'r1' } });
  await sandbox._start();

  const snapshot = await sandbox.takeCheckpoint();

  assert.equal(snapshot.labels?.['run'], 'r1');
  assert.equal(snapshot.state, 'ready');
  assert.equal(snapshot.memory, true);
  assert.match(snapshot.labels?.[CHECKPOINT_LABEL] ?? '', /^[0-9a-z]{26}$/);
  assert.ok(Number(snapshot.labels?.[TAKEN_LABEL]) > 0);
  assert.equal(fake.sandboxesById.get(sandbox.sandboxId!)!.phase, 'ready');
  assert.equal(sandbox.supportsCheckpoints, true);
});

test('a checkpoint is its newest snapshot: the older ones are deleted once the new one is stored', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  const first = await sandbox.takeCheckpoint();
  await sleep(2);
  const second = await sandbox.takeCheckpoint();

  assert.deepEqual([...fake.snapshotsById.keys()], [second.id]);
  assert.equal(fake.count(`delete-snapshot ${first.id}`), 1);
});

test('a sandbox with the same id, and no running one, goes on from its checkpoint with the processes', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();
  await writeFile(join(fake.rootOf(first.sandboxId!), 'kept.txt'), 'kept');
  const snapshot = await first.takeCheckpoint();
  await first._destroy();

  const second = sandboxOn(fake);
  await second._start();

  const create = fake.creates.at(-1)!.create;
  assert.equal(create.snapshot, snapshot.id);
  assert.equal(create.go_on, true);
  assert.equal(create.image, undefined);
  assert.equal(await readFile(join(fake.rootOf(second.sandboxId!), 'kept.txt'), 'utf8'), 'kept');
  assert.equal((await second.getInfo()).metadata?.['restoredFrom'], snapshot.id);
});

test('a sandbox that goes on from a checkpoint lists the processes it holds, and follows them from their output', async () => {
  const fake = install();
  fake.script = command => command.write('stdout', 'before\n');
  const first = sandboxOn(fake);
  await first._start();
  const server = await first.processes.spawn('server');
  await eventually(() => server.stdout === 'before\n');
  await first.takeCheckpoint();
  await first._destroy();

  const second = sandboxOn(fake);
  await second._start();

  assert.deepEqual(await second.processes.list(), [{ pid: server.pid, running: true }]);
  const handle = await second.processes.get(server.pid);
  assert.ok(handle !== undefined);
  const carried = fake.carried.get(`${second.sandboxId!}/${server.pid}`)!;
  carried.write('stdout', 'after\n');
  carried.end('exited', { exitCode: 0 });
  const result = await handle.wait();
  assert.equal(result.stdout, 'before\nafter\n');
  assert.equal(result.exitCode, 0);
});

test('a fork goes on from its seed while its own checkpoint has nothing, and writes to its own', async () => {
  const fake = install();
  const project = sandboxOn(fake, { id: 'project-42' });
  await project._start();
  const seed = await project.takeCheckpoint();

  const review = project.clone({ id: 'project-42-review', seedCheckpointName: 'project-42' });
  await review._start();
  assert.equal(fake.creates.at(-1)!.create.snapshot, seed.id);

  const own = await review.takeCheckpoint();
  assert.notEqual(own.labels?.[CHECKPOINT_LABEL], seed.labels?.[CHECKPOINT_LABEL]);
  // The seed is never replaced by the fork's snapshot.
  assert.ok(fake.snapshotsById.has(seed.id));
});

test('a snapshot that holds only the disk starts a sandbox that boots from it', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();
  const snapshot = await first.takeCheckpoint();
  fake.snapshotsById.get(snapshot.id)!.record.memory = false;
  await first._destroy();

  await sandboxOn(fake)._start();

  const create = fake.creates.at(-1)!.create;
  assert.equal(create.snapshot, snapshot.id);
  assert.equal(create.go_on, false);
});

test("a fork that cannot have its snapshot's memory fails its start, and does not run from the disk alone", async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();
  await first.takeCheckpoint();
  await first._destroy();
  fake.forksFail = true;

  const second = sandboxOn(fake);

  await assert.rejects(second._start(), /snapshot's memory/);
  assert.equal(fake.creates.length, 2);
});

test('snapshot() of a sandbox that is not running takes nothing and starts nothing; takeCheckpoint() starts it', async () => {
  const fake = install();
  const never = sandboxOn(fake, { id: 'never' });

  await never.snapshot();
  assert.equal(fake.creates.length, 0);
  assert.equal(never.status, 'pending');

  const stopped = sandboxOn(fake, { id: 'stopped' });
  await stopped._start();
  await stopped._stop();
  await stopped.snapshot();
  assert.equal(fake.snapshotsById.size, 0);
  assert.equal(fake.sandboxesById.get(stopped.sandboxId!)!.phase, 'paused');

  const taken = await stopped.takeCheckpoint();
  assert.equal(stopped.status, 'running');
  assert.ok(fake.snapshotsById.has(taken.id));
});

test("after a reset the next sandbox goes on from the checkpoint's disk alone, without its processes", async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  await writeFile(join(fake.rootOf(sandbox.sandboxId!), 'kept.txt'), 'kept');
  const snapshot = await sandbox.takeCheckpoint();
  const broken = sandbox.sandboxId!;

  await sandbox._reset();
  assert.equal(fake.sandboxesById.get(broken)!.phase, 'closed');
  await sandbox._start();

  const create = fake.creates.at(-1)!.create;
  assert.equal(create.snapshot, snapshot.id);
  assert.equal(create.go_on, false);
  assert.equal(await readFile(join(fake.rootOf(sandbox.sandboxId!), 'kept.txt'), 'utf8'), 'kept');

  // A later sandbox of the same id goes on from its checkpoint whole again.
  await sandbox.takeCheckpoint();
  await sandbox._destroy();
  await sandboxOn(fake)._start();
  assert.equal(fake.creates.at(-1)!.create.go_on, true);
});
