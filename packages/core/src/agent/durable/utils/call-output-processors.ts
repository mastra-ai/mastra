import type { RunRegistryEntry, SerializableDurableOptions } from '../types';

/**
 * Whether this process must leave a run's output processing to the starting process's reader.
 * Call-time `outputProcessors` replace the agent's own and are closures held only by the process that
 * prepared the run. Any other process runs no output processors for that run, not even the agent's,
 * and publishes every chunk unmarked, so the reader applies the caller's processors to all of them.
 * @param options - The run's serialized options, which record that the call replaced the processors
 * @param entry - The run's entry in this process; only the preparing process's entry holds them
 */
export function leavesOutputProcessorsToCaller(
  options: Pick<SerializableDurableOptions, 'callOutputProcessors'> | undefined,
  entry: Pick<RunRegistryEntry, 'holdsCallOutputProcessors'> | undefined,
): boolean {
  return options?.callOutputProcessors === true && !entry?.holdsCallOutputProcessors;
}
