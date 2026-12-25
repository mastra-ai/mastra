// On a real install, with an S3 bucket the caller's own credentials reach: a
// prefix of the bucket is mounted in a sandbox, written and read through the
// mount, kept through a pause and a resume and through a live move to another
// host, and unmounted. Each step is read again from the install itself. The
// objects it writes are left under the run's prefix, for the caller to check
// in the bucket and remove: their keys are logged as `object: s3://…`.
//
// Skipped unless an install and a bucket are named: SAHARA_MOUNT_S3_BUCKET,
// SAHARA_MOUNT_S3_REGION, SAHARA_MOUNT_S3_PREFIX and the keys
// SAHARA_MOUNT_S3_ACCESS_KEY_ID, SAHARA_MOUNT_S3_SECRET_ACCESS_KEY and
// SAHARA_MOUNT_S3_SESSION_TOKEN.
import assert from 'node:assert/strict';

import { S3Filesystem } from '@mastra/s3';
import { afterAll, test } from 'vitest';

import { TEST_MS, client, run, sandbox, sh, skip, sweepOwnRun, untilPhase } from '../../test/install';

afterAll(sweepOwnRun);

const bucket = process.env.SAHARA_MOUNT_S3_BUCKET;
const region = process.env.SAHARA_MOUNT_S3_REGION ?? 'us-east-1';
// Normalized once, as S3Filesystem stores it (no leading or trailing slash), so
// the logged cleanup URLs name the keys the mount wrote.
const prefix = `${process.env.SAHARA_MOUNT_S3_PREFIX ?? ''}${run}-scenario`.replace(/^\/+|\/+$/g, '');
const MOUNT = '/mnt/bucket';

/** Read the sandbox until it holds a host other than `from` and is ready. The test's own timeout bounds it. */
async function untilMoved(sandboxId: string, from: string): Promise<string> {
  for (;;) {
    const now = await client().sandbox(sandboxId);
    if (now.phase === 'ready' && now.host !== null && now.host !== from) {
      return now.host;
    }
    if (now.phase === 'closed') {
      throw new Error(`${sandboxId} closed while it moved`);
    }
    // Placeholder, paces: how often the sandbox is read.
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
}

test(
  'a bucket prefix is mounted, written and read, kept through a pause, a resume and a move, and unmounted',
  { skip: skip || !bucket, timeout: TEST_MS },
  async () => {
    const box = sandbox('mount');
    const files = new S3Filesystem({
      id: `${run}-mount`,
      bucket: bucket!,
      region,
      prefix,
      accessKeyId: process.env.SAHARA_MOUNT_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.SAHARA_MOUNT_S3_SECRET_ACCESS_KEY,
      sessionToken: process.env.SAHARA_MOUNT_S3_SESSION_TOKEN,
    });
    const object = (name: string): string => `s3://${bucket}/${prefix}/${name}`;
    try {
      await box._start();
      const sandboxId = box.sandboxId!;

      // Mounted: the adapter, its info and the install all say so.
      const mounted = await box.mount(files, MOUNT);
      assert.deepEqual(mounted, { success: true, mountPath: MOUNT });
      assert.equal(box.mounts.get(MOUNT)?.state, 'mounted');
      assert.deepEqual((await box.getInfo()).mounts, [{ path: MOUNT, filesystem: 's3' }]);
      const held = await client().mounts(sandboxId);
      assert.deepEqual(
        held.mounts.map(m => m.path),
        [MOUNT],
      );
      await sh(box, `mountpoint -q ${MOUNT}`);

      // Written and read through the mount.
      await sh(box, `printf 'before pause %s\\n' ${run} > ${MOUNT}/before-pause.txt`);
      assert.equal(await sh(box, `cat ${MOUNT}/before-pause.txt`), `before pause ${run}`);
      console.log(`object: ${object('before-pause.txt')}`);

      // Paused and resumed: the mount is held, and the file reads back.
      const { boot } = await client().sandbox(sandboxId);
      await box._stop();
      await untilPhase(sandboxId, 'paused');
      await box._start();
      assert.equal(box.sandboxId, sandboxId);
      assert.equal((await client().sandbox(sandboxId)).boot, boot);
      await sh(box, `mountpoint -q ${MOUNT}`);
      assert.equal(await sh(box, `cat ${MOUNT}/before-pause.txt`), `before pause ${run}`);
      await sh(box, `printf 'after resume %s\\n' ${run} > ${MOUNT}/after-resume.txt`);
      assert.equal(await sh(box, `cat ${MOUNT}/after-resume.txt`), `after resume ${run}`);
      console.log(`object: ${object('after-resume.txt')}`);

      // Moved live to another host: the mount goes with it.
      const from = (await client().sandbox(sandboxId)).host!;
      assert.equal((await client().move(sandboxId)).changed, true);
      const to = await untilMoved(sandboxId, from);
      console.log(`moved: ${from} -> ${to}`);
      assert.equal((await client().sandbox(sandboxId)).boot, boot);
      await sh(box, `mountpoint -q ${MOUNT}`);
      assert.equal(await sh(box, `cat ${MOUNT}/before-pause.txt`), `before pause ${run}`);
      assert.equal(await sh(box, `cat ${MOUNT}/after-resume.txt`), `after resume ${run}`);
      await sh(box, `printf 'after move %s\\n' ${run} > ${MOUNT}/after-move.txt`);
      assert.equal(await sh(box, `cat ${MOUNT}/after-move.txt`), `after move ${run}`);
      console.log(`object: ${object('after-move.txt')}`);
      assert.equal(
        await sh(box, `ls ${MOUNT} | sort | tr '\\n' ' '`),
        'after-move.txt after-resume.txt before-pause.txt',
      );

      // Unmounted: gone from the adapter, the install and the guest.
      await box.unmount(MOUNT);
      assert.equal(box.mounts.has(MOUNT), false);
      assert.deepEqual((await client().mounts(sandboxId)).mounts, []);
      assert.equal(await sh(box, `mountpoint -q ${MOUNT} && echo mounted || echo not-mounted`), 'not-mounted');
    } finally {
      await box._destroy();
    }
  },
);
