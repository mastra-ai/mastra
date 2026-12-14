import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Knowledge } from '@mastra/core/knowledge';
import { expect, it } from 'vitest';

import { LibSQLStore } from './index';

it('requires isolated storage, holds ownership until close and refuses an unknown floor on restart', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'knowledge-'));
  const directory = join(root, 'owner');
  const isolation = { serviceUid: process.geteuid!(), sharedRawAccess: false, otherWriters: 0 };
  const config = { id: 'books', directory, mode: 'create' as const, verifyIsolation: async () => isolation };
  const reopen = () => LibSQLStore.openKnowledgeOwner({ ...config, mode: 'reopen' });
  try {
    for (const unsafe of [{ sharedRawAccess: true }, { otherWriters: 1 }, { serviceUid: -1 }]) {
      await expect(
        LibSQLStore.openKnowledgeOwner({ ...config, verifyIsolation: async () => ({ ...isolation, ...unsafe }) }),
      ).rejects.toThrow(/isolation/);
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
    await expect(reopen()).rejects.toThrow(/EEXIST/);
    await first.close();
    const second = await reopen();
    await first.close();
    await expect(reopen()).rejects.toThrow(/EEXIST/);
    const domain = await second.getStore('knowledge');
    expect(await domain?.getPage({ id: page.id, read: 'all' })).toMatchObject({ properties: { copies: 2 } });
    await second.close();
    await chmod(directory, 0o755);
    await expect(reopen()).rejects.toThrow(/private/);
    await chmod(directory, 0o700);
    await writeFile(join(directory, 'format'), 'pageRecordsV2');
    await expect(reopen()).rejects.toThrow(/Unsupported/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
