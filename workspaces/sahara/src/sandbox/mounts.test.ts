// mount() and unmount() (D363), against a fake install whose guests hold
// mounts as asked: what a Mastra mount config becomes, the mount manager's
// states, and mounts made again in a sandbox that is made again.
import assert from 'node:assert/strict';

import type { WorkspaceFilesystem } from '@mastra/core/workspace';
import { ApiError } from '@sahara-sh/client';
import { afterAll, test } from 'vitest';

import { FakeInstall, apiError, sandboxOn } from '../../test/fake-install';
import { mountRequest } from './index';

const installs: FakeInstall[] = [];
afterAll(() => {
  for (const made of installs) {
    made.dispose();
  }
});

function fake(): FakeInstall {
  const made = new FakeInstall();
  installs.push(made);
  return made;
}

/** A filesystem as @mastra/s3 makes one: only its mount config is read. */
function s3Filesystem(config: Record<string, unknown> = {}): WorkspaceFilesystem {
  return {
    id: 's3-fs',
    name: 'S3Filesystem',
    provider: 's3',
    status: 'ready',
    getMountConfig: () => ({
      type: 's3',
      bucket: 'callers-bucket',
      prefix: '/work/space/',
      region: 'us-east-1',
      accessKeyId: 'AKIACALLER',
      secretAccessKey: 'the-callers-secret',
      sessionToken: 'the-callers-token',
      readOnly: true,
      owner: { uid: 1000, gid: 1000 },
      ...config,
    }),
  } as unknown as WorkspaceFilesystem;
}

test("an S3 mount config becomes a Sahara mount, prefix trimmed and R2's region left to its endpoint", () => {
  const request = mountRequest(s3Filesystem().getMountConfig!(), '/data');
  assert.deepEqual(request, {
    path: '/data',
    read_only: true,
    uid: 1000,
    gid: 1000,
    source: {
      s3: {
        bucket: 'callers-bucket',
        prefix: 'work/space',
        region: 'us-east-1',
        access_key_id: 'AKIACALLER',
        secret_access_key: 'the-callers-secret',
        session_token: 'the-callers-token',
      },
    },
  });
  const r2 = mountRequest(
    { type: 's3', bucket: 'b', region: 'auto', endpoint: 'https://x.r2.cloudflarestorage.com' } as never,
    '/r2',
  );
  assert.deepEqual(r2?.source, { s3: { bucket: 'b', endpoint: 'https://x.r2.cloudflarestorage.com' } });
  const gcs = mountRequest({ type: 'gcs', bucket: 'g', serviceAccountKey: '{}', prefix: 'p' } as never, '/g');
  assert.deepEqual(gcs, {
    path: '/g',
    read_only: false,
    source: { gcs: { bucket: 'g', prefix: 'p', service_account_key: '{}' } },
  });
  assert.equal(mountRequest({ type: 'azure' }, '/a'), undefined);
});

test('mount() mounts, is tracked as mounted and listed in getInfo, and unmount() lets it go', async () => {
  const install = fake();
  const sandbox = sandboxOn(install);
  await sandbox._start();
  const result = await sandbox.mount(s3Filesystem(), '/data');
  assert.deepEqual(result, { success: true, mountPath: '/data' });
  assert.equal(sandbox.mounts.get('/data')?.state, 'mounted');
  assert.ok(install.mountsOf.get(sandbox.sandboxId!)?.has('/data'));
  const info = await sandbox.getInfo();
  assert.deepEqual(info.mounts, [{ path: '/data', filesystem: 's3' }]);
  await sandbox.unmount('/data');
  assert.equal(sandbox.mounts.has('/data'), false);
  assert.equal(install.mountsOf.get(sandbox.sandboxId!)?.has('/data'), false);
});

test('a mount config of another type is unsupported, and nothing is asked of the install', async () => {
  const install = fake();
  const sandbox = sandboxOn(install);
  await sandbox._start();
  const azure = {
    id: 'az',
    name: 'Azure',
    provider: 'azure',
    status: 'ready',
    getMountConfig: () => ({ type: 'azure' }),
  };
  const result = await sandbox.mount(azure as unknown as WorkspaceFilesystem, '/az');
  assert.equal(result.success, false);
  assert.equal(sandbox.mounts.get('/az')?.state, 'unsupported');
  assert.ok(!install.calls.some(call => call.startsWith('mount ')));
});

test('an image without the tool is unavailable, and a refusal of the store is an error', async () => {
  const install = fake();
  const sandbox = sandboxOn(install);
  await sandbox._start();
  install.refuseMount = new ApiError({
    kind: 'rejected',
    reason: 'rejected',
    message: "the sandbox's image has no mount-s3, which an S3 mount needs",
    retry_after_ms: null,
  });
  const missing = await sandbox.mount(s3Filesystem(), '/data');
  assert.equal(missing.success, false);
  assert.equal(missing.unavailable, true);
  assert.equal(sandbox.mounts.get('/data')?.state, 'unavailable');
  install.refuseMount = apiError('invalid_request', 'invalid_request');
  const refused = await sandbox.mount(s3Filesystem(), '/other');
  assert.equal(refused.success, false);
  assert.equal(refused.unavailable, undefined);
  assert.equal(sandbox.mounts.get('/other')?.state, 'error');
});

test('a mount is made again in the sandbox that replaces one closed outside the adapter', async () => {
  const install = fake();
  const sandbox = sandboxOn(install);
  await sandbox._start();
  await sandbox.mount(s3Filesystem(), '/data');
  const first = sandbox.sandboxId!;
  await install.close(first);
  await sandbox._stop();
  await sandbox._start();
  const second = sandbox.sandboxId!;
  assert.notEqual(second, first);
  assert.ok(install.mountsOf.get(second)?.has('/data'), 'mounted again in the new sandbox');
  assert.equal(sandbox.mounts.get('/data')?.state, 'mounted');
});

test('a mount goes on through a pause and a resume, asked again and answered as it was', async () => {
  const install = fake();
  const sandbox = sandboxOn(install);
  await sandbox._start();
  await sandbox.mount(s3Filesystem(), '/data');
  await sandbox._stop();
  await sandbox._start();
  assert.equal(sandbox.mounts.get('/data')?.state, 'mounted');
  assert.equal(install.mountsOf.get(sandbox.sandboxId!)?.size, 1);
});
