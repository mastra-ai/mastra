// Public web addresses of ports, against a fake install.
import assert from 'node:assert/strict';

import { afterAll, test } from 'vitest';

import { FakeInstall, apiError, sandboxOn } from '../../test/fake-install';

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

test('getPortUrl() opens the port to the given networks and gives its address', async () => {
  const fake = install();
  const sandbox = sandboxOn(fake, { portsFrom: ['203.0.113.0/24'] });
  await sandbox._start();

  const url = await sandbox.networking.getPortUrl(3000);

  assert.match(url ?? '', /^https:\/\/3000-/);
  assert.deepEqual(fake.ports, [{ id: sandbox.sandboxId, port: 3000, from: ['203.0.113.0/24'] }]);
});

test('getPortUrl() is null before start', async () => {
  assert.equal(await sandboxOn(install()).networking.getPortUrl(3000), null);
});

test('getPortUrl() is null on an install with no domain for the web', async () => {
  const fake = install();
  fake.refusePort = apiError('rejected');
  const sandbox = sandboxOn(fake);
  await sandbox._start();

  assert.equal(await sandbox.networking.getPortUrl(3000), null);
});
