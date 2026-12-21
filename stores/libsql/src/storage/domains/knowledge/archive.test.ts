import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { verifyPersistedCapture } from '../../../../../../packages/core/src/knowledge/__tests__/archive-fixtures';
import { LibSQLStore } from '../../index';

it('verifies signed references and exclusions after reopening a Knowledge file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-archive-'));
  const open = () => new LibSQLStore({ id: 'archive', url: `file:${join(dir, 'archive.db')}` });
  let store: LibSQLStore | undefined;
  try {
    const initial = open();
    store = initial;
    await verifyPersistedCapture(initial, async () => {
      await initial.close();
      store = open();
      return store;
    });
  } finally {
    try {
      await store?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}, 60000);
