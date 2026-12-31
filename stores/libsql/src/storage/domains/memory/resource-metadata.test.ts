import { createClient } from '@libsql/client';
import { expect, it, onTestFinished } from 'vitest';
import { LibSQLStore } from '../../index';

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
