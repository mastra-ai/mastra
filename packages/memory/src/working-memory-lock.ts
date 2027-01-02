import { Mutex } from 'async-mutex';

// Share the read-modify-write lock across Memory instances in this process. Stores
// with atomic resource merges also protect writes from other processes.
const locks = new Map<string, Mutex>();
export async function acquireWorkingMemoryLock(key: string) {
  const mutex = locks.get(key) ?? new Mutex();
  locks.set(key, mutex);
  const release = await mutex.acquire();
  return () => {
    release();
    if (!mutex.isLocked()) locks.delete(key);
  };
}
