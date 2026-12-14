import type { MastraCompositeStore } from '../storage/base';
import type { MemoryStorage } from '../storage/domains/memory/base';
import type { ThreadStateStorage } from '../storage/domains/thread-state/base';
export type Stores = { memory: MemoryStorage; state: ThreadStateStorage; resourceId: string };
export type Location = { storage: MastraCompositeStore; resourceId: string };
export async function stores({ storage, resourceId }: Location): Promise<Stores> {
  const [memory, state] = await Promise.all([storage.getStore('memory'), storage.getStore('threadState')]);
  if (!memory || !state || !resourceId.trim())
    throw new Error('Conversations require memory, threadState and a resourceId');
  return { memory, state, resourceId };
}
