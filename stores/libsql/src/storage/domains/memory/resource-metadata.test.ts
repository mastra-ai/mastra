import { createClient } from '@libsql/client';
import { expect, it, onTestFinished } from 'vitest';
import { LibSQLStore } from '../../index';

it('can be read on a client with one connection while a resource is updated', async () => {
  const client = createClient({ url: ':memory:' });
  onTestFinished(() => client.close());
  const storage = new LibSQLStore({ id: 'resource-reads', client });
  await storage.init();
  const memory = (await storage.getStore('memory'))!;
  const resourceId = 'resource';

  for (const workingMemory of ['first', 'second']) {
    let done = false;
    const update = memory.updateResource({ resourceId, workingMemory }).finally(() => (done = true));
    const reads: Promise<unknown>[] = [];
    // One read at each step of the update.
    while (!done) {
      reads.push(memory.getResourceById({ resourceId }));
      await Promise.resolve();
    }
    await update;
    await Promise.all(reads);
  }
});

it.each(['a new', 'a stored'])('updates %s resource with metadata that has a circular reference', async kind => {
  const client = createClient({ url: 'file::memory:?cache=shared' });
  onTestFinished(() => client.close());
  const storage = new LibSQLStore({ id: 'resource-metadata', client });
  await storage.init();
  const memory = (await storage.getStore('memory'))!;
  const resourceId = `resource-${kind}`;
  if (kind === 'a stored') await memory.updateResource({ resourceId, workingMemory: 'notes' });

  const metadata: Record<string, unknown> = { plan: 'pro' };
  metadata.self = metadata;
  await memory.updateResource({ resourceId, metadata });

  expect((await memory.getResourceById({ resourceId }))!.metadata).toMatchObject({ plan: 'pro' });
});
