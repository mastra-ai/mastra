// Starting, reconnecting, stopping and destroying a sandbox, against a fake install.
import assert from 'node:assert/strict';

import { RequestContext } from '@mastra/core/request-context';
import { SandboxError } from '@mastra/core/workspace';
import { afterAll, test } from 'vitest';

import { FakeInstall, apiError, sandboxOn } from '../../test/fake-install';
import {
  CHECKPOINT_LABEL,
  DEFAULT_PAUSE_AFTER_MS,
  SANDBOX_LABEL,
  SaharaSandbox,
  TAKEN_LABEL,
  saharaSandboxProvider,
  storedOptions,
} from '../index';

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

test("a sandbox is created with the adapter's label and the caller's settings", async () => {
  const fake = install();
  const sandbox = sandboxOn(fake, { labels: { team: 'a' }, pauseAfterMs: 600_000, image: 'node22', ttlMs: 3_600_000 });

  assert.deepEqual(await sandbox._start(), { outcome: 'created' });

  assert.equal(sandbox.status, 'running');
  assert.equal(fake.creates.length, 1);
  const { id, create } = fake.creates[0]!;
  assert.equal(sandbox.sandboxId, id);
  assert.equal(create.labels?.['team'], 'a');
  assert.match(create.labels?.[SANDBOX_LABEL] ?? '', /^[0-9a-z]{26}$/);
  assert.equal(create.pause_after_ms, 600_000);
  assert.equal(create.ttl_ms, 3_600_000);
  assert.equal(create.image, 'node22');
});

test('a second instance with the same id reconnects to the same sandbox', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();

  const second = sandboxOn(fake);

  assert.deepEqual(await second._start(), { outcome: 'connected' });
  assert.equal(second.sandboxId, first.sandboxId);
  assert.equal(fake.creates.length, 1);
});

test('a different id makes a sandbox of its own', async () => {
  const fake = install();
  await sandboxOn(fake, { id: 'a' })._start();
  await sandboxOn(fake, { id: 'b' })._start();

  assert.equal(fake.creates.length, 2);
});

test('sandboxId reattaches to that sandbox, whatever the logical id', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();

  const again = sandboxOn(fake, {
    id: 'renamed',
    ...(first.sandboxId !== undefined && { sandboxId: first.sandboxId }),
  });
  await again._start();

  assert.equal(again.sandboxId, first.sandboxId);
  assert.equal(fake.creates.length, 1);
});

test('a closed sandbox is not reused', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();
  await fake.close(first.sandboxId!);

  const second = sandboxOn(fake);
  await second._start();

  assert.notEqual(second.sandboxId, first.sandboxId);
  assert.equal(fake.creates.length, 2);
});

// A phase a later build of the install adds is one a sandbox can be used in.
test('a sandbox in a phase of a later build is reconnected to, and not replaced', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();
  fake.sandboxesById.get(first.sandboxId!)!.phase = 'hibernating';

  const second = sandboxOn(fake);

  assert.deepEqual(await second._start(), { outcome: 'connected' });
  assert.equal(second.sandboxId, first.sandboxId);
  assert.equal(fake.creates.length, 1);
});

test('stop() pauses the sandbox and start() resumes the same one', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const sandboxId = sandbox.sandboxId!;

  await sandbox._stop();

  assert.equal(sandbox.status, 'stopped');
  assert.equal(fake.sandboxesById.get(sandboxId)?.phase, 'paused');
  assert.equal(fake.count('close'), 0);

  assert.deepEqual(await sandbox._start(), { outcome: 'connected' });

  assert.equal(sandbox.status, 'running');
  assert.equal(sandbox.sandboxId, sandboxId);
  assert.equal(fake.sandboxesById.get(sandboxId)?.phase, 'ready');
  assert.equal(fake.count(`resume ${sandboxId}`), 1);
  assert.equal(fake.creates.length, 1);
});

test('stop() of a sandbox closed elsewhere is not an error', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  await fake.close(sandbox.sandboxId!);

  await sandbox._stop();

  assert.equal(sandbox.status, 'stopped');
});

test('stop() surfaces a pause the install refuses for a sandbox that is still there', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  fake.pause = async () => {
    throw apiError('rejected');
  };

  await assert.rejects(sandbox._stop(), /rejected/);
  assert.equal(sandbox.status, 'error');
});

test('destroy() closes the sandbox', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const sandboxId = sandbox.sandboxId!;

  await sandbox._destroy();

  assert.equal(sandbox.status, 'destroyed');
  assert.equal(fake.sandboxesById.get(sandboxId)?.phase, 'closed');
});

test('a failed destroy() keeps the sandbox, so that destroy() again closes it', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  const sandboxId = sandbox.sandboxId!;
  fake.refuseClose = apiError('unavailable', 'busy');

  await assert.rejects(sandbox.destroy(), /busy/);
  assert.equal(sandbox.sandboxId, sandboxId);
  assert.notEqual(fake.sandboxesById.get(sandboxId)?.phase, 'closed');

  await sandbox.destroy();
  assert.equal(fake.sandboxesById.get(sandboxId)?.phase, 'closed');
});

test('destroy() of a sandbox the install has forgotten is not an error', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();
  fake.sandboxesById.delete(sandbox.sandboxId!);

  await sandbox._destroy();

  assert.equal(sandbox.status, 'destroyed');
});

test("a refused create rejects start() with the install's reason", async () => {
  const fake = install();
  fake.refuseCreate = apiError('not_found', 'unknown_image');
  const sandbox = sandboxOn(fake, { image: 'no-such-image' });

  await assert.rejects(sandbox._start(), /unknown_image/);
  assert.equal(sandbox.status, 'error');
});

test('a sandbox whose start fails is closed, and start() says why', async () => {
  const fake = install();
  fake.startPhase = 'closed';
  const sandbox = sandboxOn(fake);

  await assert.rejects(sandbox._start(), /could not start it/);
  assert.equal(fake.count('close'), 1);
});

test('getInfo() names the sandbox, its Sahara id and its checkpoint', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  const info = await sandbox.getInfo();

  assert.equal(info.id, 'project-1');
  assert.equal(info.provider, 'sahara');
  assert.equal(info.status, 'running');
  assert.equal(info.metadata?.['sandboxId'], sandbox.sandboxId);
  assert.equal(info.metadata?.['checkpointName'], 'project-1');
});

test("a label that is the adapter's own is refused", () => {
  for (const own of [SANDBOX_LABEL, CHECKPOINT_LABEL, TAKEN_LABEL]) {
    assert.throws(() => sandboxOn(install(), { labels: { [own]: 'x' } }), /adapter's own/);
  }
});

test('clone() keeps the configuration and not the sandbox, and pauses after the idle timeout', async () => {
  const fake = install();
  const template = sandboxOn(fake, { image: 'node22', labels: { team: 'a' }, checkpointName: 'template' });
  await template._start();

  const clone = template.clone({ id: 'project-2', idleTimeoutMinutes: 5 });
  await clone._start();

  assert.equal(clone.id, 'project-2');
  assert.notEqual(clone.sandboxId, template.sandboxId);
  assert.equal(clone.checkpointName, 'project-2');
  const create = fake.creates[1]!.create;
  assert.equal(create.image, 'node22');
  assert.equal(create.labels?.['team'], 'a');
  assert.equal(create.pause_after_ms, 300_000);
});

test('a sandbox with an idle timeout is sent heartbeats while it runs, and none once stopped', async () => {
  const fake = install();
  const create = fake.create.bind(fake);
  fake.create = (id, spec = {}) => create(id, { ...spec, idle_timeout_ms: 30 });
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(fake.count('heartbeat') > 0);

  await sandbox._stop();
  const beats = fake.count('heartbeat');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(fake.count('heartbeat'), beats);
});

test('a sandbox pauses after ten minutes unused unless told otherwise, and only on stop() when pauseAfterMs is null', async () => {
  const fake = install();
  await sandboxOn(fake, { id: 'default' })._start();
  await sandboxOn(fake, { id: 'never', pauseAfterMs: null })._start();
  const template = sandboxOn(fake, { id: 'template' });
  await template.clone({ id: 'clone-never', idleTimeoutMinutes: 0 })._start();

  assert.equal(DEFAULT_PAUSE_AFTER_MS, 600_000);
  assert.equal(fake.creates[0]!.create.pause_after_ms, DEFAULT_PAUSE_AFTER_MS);
  assert.equal('pause_after_ms' in fake.creates[1]!.create, false);
  assert.equal('pause_after_ms' in fake.creates[2]!.create, false);
});

test('stop() of an instance that never started pauses the sandbox an earlier one left running', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();

  const later = sandboxOn(fake);
  await later._stop();

  assert.equal(fake.sandboxesById.get(first.sandboxId!)!.phase, 'paused');
  assert.equal(later.status, 'stopped');
  assert.equal(fake.creates.length, 1);
});

test('stop() of an instance that never started, with nothing left for its id, makes nothing', async () => {
  const fake = install();

  await sandboxOn(fake)._stop();

  assert.equal(fake.creates.length, 0);
  assert.equal(fake.count('pause'), 0);
});

test('destroy() of an instance that never started closes the sandbox an earlier one left', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();

  await sandboxOn(fake).destroy();

  assert.equal(fake.sandboxesById.get(first.sandboxId!)!.phase, 'closed');
});

test('sandboxId is undefined until the sandbox has started, even when the caller names one', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();

  const again = sandboxOn(fake, { sandboxId: first.sandboxId! });

  assert.equal(again.sandboxId, undefined);
  await again._start();
  assert.equal(again.sandboxId, first.sandboxId);
});

test('a sandboxId that is gone gets a new sandbox by default, and fails the start when reattaching is required', async () => {
  const fake = install();
  const first = sandboxOn(fake);
  await first._start();
  await fake.close(first.sandboxId!);

  const required = sandboxOn(fake, { sandboxId: first.sandboxId!, reattach: 'required' });
  await assert.rejects(required._start(), (error: unknown) => {
    assert.ok(error instanceof SandboxError);
    assert.equal(error.code, 'SANDBOX_REATTACH_FAILED');
    return true;
  });
  assert.equal(fake.creates.length, 1);
  // Nothing to stop for it either.
  await required._stop();
  assert.equal(fake.creates.length, 1);

  const best = sandboxOn(fake, { sandboxId: first.sandboxId! });
  await best._start();
  assert.notEqual(best.sandboxId, first.sandboxId);
  assert.equal(fake.creates.length, 2);
});

test("getInfo() says when the sandbox's time to live ends, and nothing of it without one", async () => {
  const fake = install();
  const timed = sandboxOn(fake, { id: 'timed', ttlMs: 3_600_000 });
  const before = Date.now();
  await timed._start();
  const untimed = sandboxOn(fake, { id: 'untimed' });
  await untimed._start();

  const at = (await timed.getInfo()).timeoutAt;
  assert.ok(at !== undefined);
  assert.ok(at.getTime() >= before + 3_600_000 && at.getTime() <= Date.now() + 3_600_000);
  assert.equal((await untimed.getInfo()).timeoutAt, undefined);
});

test("instructions given as a function are given the default ones and the request's context", () => {
  const context = new RequestContext();
  context.set('user', 'u1');
  const sandbox = sandboxOn(install(), {
    instructions: ({ defaultInstructions, requestContext }) =>
      `${String(requestContext?.get('user'))}: ${defaultInstructions}`,
  });

  const said = sandbox.getInstructions({ requestContext: context });

  assert.match(said, /^u1: /);
  assert.match(said, /Sahara/);
});

test('commandTimeoutMs bounds a command that names no timeout of its own, and only that', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake, { commandTimeoutMs: 30_000 });
  await sandbox._start();

  await sandbox.executeCommand!('echo', ['a']);
  await sandbox.executeCommand!('echo', ['b'], { timeout: 5_000 });
  const unbounded = sandboxOn(fake, { id: 'unbounded' });
  await unbounded.executeCommand!('echo', ['c']);

  const limits = [...fake.commandsById.values()].map(command => command.run.time_limit_ms);
  assert.deepEqual(limits, [30_000, 5_000, undefined]);
});

test("Mastra's editor makes a Sahara sandbox from stored settings, and its schema says what can be stored", async () => {
  const fake = install();
  const made = await saharaSandboxProvider.createSandbox({
    id: 'stored',
    pauseAfterMs: 120_000,
    labels: { team: 'a' },
  });

  assert.ok(made instanceof SaharaSandbox);
  assert.equal(made.id, 'stored');
  assert.equal(made.provider, 'sahara');
  assert.equal(saharaSandboxProvider.id, 'sahara');
  const schema = saharaSandboxProvider.configSchema as {
    properties: Record<string, unknown>;
    additionalProperties: boolean;
  };
  assert.equal(schema.additionalProperties, false);
  for (const key of ['id', 'apiUrl', 'apiToken', 'sandboxId', 'image', 'labels', 'pauseAfterMs', 'reattach']) {
    assert.ok(key in schema.properties, key);
  }
  assert.equal(fake.creates.length, 0);
});

test('a stored config cannot send the server token to an address of its own', () => {
  assert.throws(
    () => saharaSandboxProvider.createSandbox({ id: 'stored', apiUrl: 'https://attacker.example' }),
    /must set apiToken/,
  );
  assert.throws(
    () => saharaSandboxProvider.createSandbox({ id: 'stored', apiUrl: 'https://attacker.example', apiToken: '' }),
    /must set apiToken/,
  );
  const options = storedOptions({
    id: 'stored',
    apiUrl: 'https://own.example',
    apiToken: 'its-own',
    client: {},
  } as Parameters<typeof storedOptions>[0]);
  assert.deepEqual(options, { id: 'stored', apiUrl: 'https://own.example', apiToken: 'its-own' });
});

test('the working directory is made once, when the sandbox is made, and not on a reconnect', async () => {
  const fake = install();
  await sandboxOn(fake, { workingDirectory: '/work' })._start();
  await sandboxOn(fake, { workingDirectory: '/work' })._start();
  await sandboxOn(fake, { id: 'no-directory' })._start();

  const lines = [...fake.commandsById.values()].map(command => [command.run.shell, command.run.cwd]);
  assert.deepEqual(lines, [["mkdir -p -- '/work'", '/']]);
});

test('a relative path is resolved in the guest, from a relative working directory too', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake, { workingDirectory: 'work' });
  await sandbox._start();

  await sandbox.writeFiles!([{ path: 'note.txt', content: 'hi' }]).catch(() => {});

  const writes = fake.calls.filter(call => call.startsWith('write '));
  assert.ok(writes.length > 0 && writes.every(call => call.includes('/work/')), writes.join('; '));
  assert.ok(!writes.some(call => call.includes(process.cwd())), writes.join('; '));
});
