import type { RequestContext } from '../../../request-context';
import { getLiveRunRequestContext } from '../run-registry';
import { segmentCallOutputProcessors } from '../segment-spans';
import type { RunRegistryEntry, SerializableDurableOptions } from '../types';

/**
 * Whether this process must leave a run's output processing to the starting process's reader.
 * Call-time `outputProcessors` replace the agent's own and are closures held only by the process that
 * prepared the run, or resumed it with its own. Any other process runs no output processors for that
 * run, not even the agent's, and publishes every chunk unmarked, so the reader applies the caller's
 * processors to all of them.
 * @param options - The run's serialized options, which record that the starting call replaced the processors
 * @param entry - The run's entry in this process; only the preparing or resuming process's entry holds them
 * @param requestContext - The step's request context, which records that a resume passed its own processors
 * @param runId - The run the request context entry belongs to
 */
export function leavesOutputProcessorsToCaller(
  options: Pick<SerializableDurableOptions, 'callOutputProcessors'> | undefined,
  entry: Pick<RunRegistryEntry, 'holdsCallOutputProcessors' | 'requestContext' | 'requestContextRebuilt'> | undefined,
  requestContext?: Pick<RequestContext, 'getRaw'>,
  runId?: string,
): boolean {
  // The persisted marker only knows the call that started the run; a resume that passed its own
  // processors says so on the segment's request context.
  const resumeCarried = runId !== undefined && segmentCallOutputProcessors(requestContext, runId);
  const replaced = options?.callOutputProcessors === true || resumeCarried;
  if (!replaced) return false;
  if (!entry?.holdsCallOutputProcessors) return true;
  // The resume's processors are held only by the entry of that segment's execution. Another process's
  // entry may still hold an earlier call's, which are not this segment's.
  return (
    resumeCarried &&
    !!requestContext &&
    !getLiveRunRequestContext(entry as RunRegistryEntry, runId, requestContext as RequestContext)
  );
}
