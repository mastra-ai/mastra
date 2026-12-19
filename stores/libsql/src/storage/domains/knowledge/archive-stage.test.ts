import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { expect, it } from 'vitest';
import { KnowledgeLibSQL } from './index';

it('resumes only committed private batches after reopening a LibSQL file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-stage-'));
  const url = 'file:' + join(dir, 'journal.db');
  let client = createClient({ url });
  try {
    const store = new KnowledgeLibSQL({ client });
    const namespace = randomUUID();
    const first = JSON.stringify({ kind: 'page', name: 'Private' });
    await store.init();
    await store.archiveStage.init();
    await store.transaction(tx => tx.archiveStage!.append(namespace, 0, first));
    await expect(
      store.transaction(async tx => {
        await tx.archiveStage!.append(namespace, 1, 'aborted');
        throw new Error('interrupted batch');
      }),
    ).rejects.toThrow('interrupted batch');
    client.close();
    client = createClient({ url });
    const reopened = new KnowledgeLibSQL({ client });
    await reopened.init();
    await reopened.archiveStage.init();
    const read = () => reopened.transaction(tx => tx.archiveStage!.read(namespace));
    expect(await read()).toEqual([first]);
    await reopened.transaction(tx => tx.archiveStage!.append(namespace, 1, 'resumed'));
    expect((await reopened.listPages({ read: 'all', limit: 10 })).pages).toEqual([]);
    await reopened.dangerouslyClearAll();
    await reopened.dangerouslyReset();
    expect(await read()).toEqual([first, 'resumed']);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
