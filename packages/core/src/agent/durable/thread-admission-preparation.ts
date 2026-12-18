import type { IMastraLogger } from '../../logger';
import type { Mastra } from '../../mastra';
import type { MastraMemory } from '../../memory/memory';
import type { MemoryConfig, StorageThreadType } from '../../memory/types';
import type { MemoryStorage } from '../../storage/domains/memory/base';
import { assertThreadOwnedByResource } from '../memory-thread-ownership';
import { admissionError, admitThreadExecution, THREAD_ADMISSION_THREAD_NOT_FOUND_ERROR_ID } from './thread-admission';
import type { ThreadAdmissionRequest } from './thread-admission';

/**
 * The thread steps of a durable start admitted through storage, in the order that keeps a run that
 * did not win the thread from touching it:
 *
 * 1. Authorize writing to the thread, whether or not it exists: an admitted run will write to it.
 * 2. Create it without overwriting a thread another caller created first, through the memory so
 *    its own creation logic applies, then check whose it is.
 * 3. Wait for and take the thread.
 * 4. Read the thread again: it may have changed while this run waited.
 *
 * Records the admission on `request` as soon as it is taken, so a failure in step 4 gives it back.
 */
export async function prepareAdmittedThread({
  mastra,
  memory,
  store,
  request,
  threadId,
  resourceId,
  title,
  metadata,
  memoryConfig,
  agentName,
  authorizeWrite,
  logger,
}: {
  mastra: Mastra;
  memory: MastraMemory;
  store: MemoryStorage;
  request: ThreadAdmissionRequest;
  threadId: string;
  resourceId: string;
  title?: string;
  metadata?: Record<string, unknown>;
  memoryConfig?: MemoryConfig;
  agentName: string;
  authorizeWrite: () => Promise<void>;
  logger?: IMastraLogger;
}): Promise<StorageThreadType> {
  await authorizeWrite();

  const created = await memory.createThreadIfAbsent({ threadId, resourceId, title, metadata, memoryConfig });
  // Selection checked the memory can do this; a memory that changed its answer since is refused, not worked around.
  if (!created) throw new Error(`Memory can no longer create thread "${threadId}" without overwriting it`);
  assertThreadOwnedByResource({ thread: created.thread, resourceId, agentName });

  await admitThreadExecution({
    mastra,
    store,
    threadId,
    resourceId,
    execution: request.execution,
    abortSignal: request.abortSignal,
    isAborted: request.isAborted,
    parkedPolicy: request.parkedPolicy,
    logger,
  });
  request.admitted = { store, threadId, resourceId, execution: request.execution };

  // Admission checked the thread's resource in the same write; this reads what the run will use.
  const thread = await memory.getThreadById({ threadId });
  if (!thread) {
    throw admissionError(THREAD_ADMISSION_THREAD_NOT_FOUND_ERROR_ID, `Thread "${threadId}" no longer exists.`, {
      threadId,
      resourceId,
      runId: request.execution.runId,
    });
  }
  assertThreadOwnedByResource({ thread, resourceId, agentName });
  return thread;
}
