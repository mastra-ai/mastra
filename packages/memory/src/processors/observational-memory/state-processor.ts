import { createHash } from 'node:crypto';

import { parseMemoryRequestContext } from '@mastra/core/memory';
import type { ComputeStateSignalArgs, ComputeStateSignalResult, Processor } from '@mastra/core/processors';

import type { ObservationalMemory } from './observational-memory';

export const OBSERVATIONAL_MEMORY_STATE_ID = 'observational-memory';
export const OBSERVATIONAL_MEMORY_STATE_PROCESSOR_ID = 'observational-memory-state';

// Keyed by the request context that Memory resolved the processors for and the run then uses, so a pairing made
// for one request never authorizes the same OM processor in another request's chain.
const omStateDeliveryByRequest = new WeakMap<object, WeakSet<object>>();

/** Records that this request's processors include a state processor for this OM processor's engine. */
export function markOMStateDelivery(omProcessor: object, requestContext: object): void {
  let paired = omStateDeliveryByRequest.get(requestContext);
  if (!paired) {
    paired = new WeakSet();
    omStateDeliveryByRequest.set(requestContext, paired);
  }
  paired.add(omProcessor);
}

/** Drops this request's pairings, for a list where Memory cannot see which OM processor runs. */
export function clearOMStateDelivery(requestContext: object): void {
  omStateDeliveryByRequest.delete(requestContext);
}

/** Whether Memory paired this OM processor with a state processor when it resolved this request's processors. */
export function hasOMStateDelivery(omProcessor: object, requestContext: object | undefined): boolean {
  return requestContext ? (omStateDeliveryByRequest.get(requestContext)?.has(omProcessor) ?? false) : false;
}

/**
 * Delivers Observational Memory's extracted values (current task, suggested response and custom
 * extractors) as a state signal, so they stay out of the system prompt. Enabled by
 * `observationalMemory.stateSignals`; the OM processor then leaves the sections out of its context, except on
 * read-only calls, which keep them there because a state signal is saved to the thread.
 */
export class ObservationalMemoryStateProcessor implements Processor<typeof OBSERVATIONAL_MEMORY_STATE_PROCESSOR_ID> {
  readonly id = OBSERVATIONAL_MEMORY_STATE_PROCESSOR_ID;
  readonly stateId = OBSERVATIONAL_MEMORY_STATE_ID;

  constructor(private readonly engine: ObservationalMemory) {}

  async computeStateSignal(args: ComputeStateSignalArgs): Promise<ComputeStateSignalResult> {
    // A state signal is saved to the thread, so read-only calls keep the sections in the system prompt instead.
    if (parseMemoryRequestContext(args.requestContext)?.memoryConfig?.readOnly) return;

    const contents = await this.engine.buildExtractedValueStateContents(args.threadId);
    // Once values were sent, an empty state replaces them; a thread that never had any gets nothing.
    if (!contents && !args.tracking?.currentCacheKey) return;

    const cacheKey = `sha256:${createHash('sha256').update(contents).digest('hex')}`;
    if (args.tracking?.currentCacheKey === cacheKey && args.contextWindow.hasSnapshot) return;

    return {
      id: OBSERVATIONAL_MEMORY_STATE_ID,
      mode: 'snapshot',
      cacheKey,
      tagName: 'observational-memory',
      contents,
    };
  }
}
