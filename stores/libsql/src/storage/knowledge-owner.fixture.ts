import assert from 'node:assert/strict';
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Knowledge } from '@mastra/core/knowledge';

import { LibSQLStore } from './index';

async function run() {
  // Container runners may start as root. Drop privileges in this child only.
  if (process.geteuid!() === 0) {
    await assert.rejects(
      LibSQLStore.openKnowledgeOwner({
        id: 'books',
        directory: tmpdir(),
        mode: 'reopen',
        verifyIsolation: async () => assert.fail('root must be rejected before preflight'),
      }),
      /non-root/,
    );
    process.setgroups!([]);
    process.setgid!(65534);
    process.setuid!(65534);
  }
  const root = await mkdtemp(join(await realpath(tmpdir()), 'knowledge-'));
  const directory = join(root, 'owner');
  const isolation = { serviceUid: process.geteuid!(), sharedRawAccess: false, otherWriters: 0 };
  const config = { id: 'books', directory, mode: 'create' as const, verifyIsolation: async () => isolation };
  const reopen = () => LibSQLStore.openKnowledgeOwner({ ...config, mode: 'reopen' });
  try {
    for (const unsafe of [{ sharedRawAccess: true }, { otherWriters: 1 }, { serviceUid: -1 }]) {
      await assert.rejects(
        LibSQLStore.openKnowledgeOwner({ ...config, verifyIsolation: async () => ({ ...isolation, ...unsafe }) }),
        /isolation/,
      );
    }
    const first = await LibSQLStore.openKnowledgeOwner(config);
    const kb = new Knowledge({ storage: first, scopes: { 'docs:$id': {} } });
    const { page } = await kb.upsertPage({
      scope: 'docs:books',
      path: 'book',
      name: 'Book',
      type: 'book',
      properties: { copies: 2 },
    });
    await assert.rejects(reopen(), /EEXIST/);
    await first.close();
    const second = await reopen();
    await first.close();
    await assert.rejects(reopen(), /EEXIST/);
    const domain = await second.getStore('knowledge');
    const restored = await domain?.getPage({ id: page.id, read: 'all' });
    assert.deepEqual(restored?.properties, { copies: 2 });
    await second.close();
    await chmod(directory, 0o755);
    await assert.rejects(reopen(), /private/);
    await chmod(directory, 0o700);
    await writeFile(join(directory, 'format'), 'pageRecordsV2');
    await assert.rejects(reopen(), /Unsupported/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

process.once('message', () => {
  void run().then(() => process.send!('verified'));
});
process.send!('ready');
