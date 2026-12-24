import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeSiblingInstanceCases } from '../../../../packages/core/src/agent/durable/test-utils/sibling-instance-cases';
import { LibSQLStore } from '../index';

// LibSQL guards workflow steps, so durable-agent steps go to the shared broker topic rather than
// staying process-local: a sibling instance in the same process receives them too.
describe('LibSQL sibling Mastra instances', () => {
  let dir: string;
  let count = 0;
  const stores: LibSQLStore[] = [];
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mastra-sibling-instances-'));
  });
  afterAll(async () => {
    await Promise.all(stores.map(store => store.close?.()));
    // Windows can hold the file a moment after the client closes.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const createStorage = async () => {
    const store = new LibSQLStore({ id: `sibling-${count}`, url: `file:${join(dir, `runs-${count++}.db`)}` });
    stores.push(store);
    await store.init();
    return store;
  };

  it('guards workflow steps', async () => {
    const store = await createStorage();
    expect((await store.getStore('workflows'))!.supportsWorkflowStepGuards()).toBe(true);
  });

  describeSiblingInstanceCases({ createStorage });
});
