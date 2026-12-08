import { createHash } from 'node:crypto';

import type { MessageList } from '@mastra/core/agent';
import { parseMemoryRequestContext } from '@mastra/core/memory';
import type {
  ComputeStateSignalArgs,
  ComputeStateSignalResult,
  ProcessInputStepArgs,
  Processor,
} from '@mastra/core/processors';

import type { ObservationalMemory } from './observational-memory';

export const OBSERVATIONAL_MEMORY_STATE_ID = 'observational-memory';
export const OBSERVATIONAL_MEMORY_STATE_PROCESSOR_ID = 'observational-memory-state';

export const OBSERVATIONAL_MEMORY_STATE_PAIRING_ID = 'observational-memory-state-pairing';

// Keyed by the run's message list, so a delivery seen in one chain never authorizes an OM processor in another chain,
// even when both chains share a request context or the same processor instance.
const omStateDeliveryByRun = new WeakMap<object, WeakSet<ObservationalMemory>>();

function markOMStateDelivery(messageList: object, engine: ObservationalMemory): void {
  let delivered = omStateDeliveryByRun.get(messageList);
  if (!delivered) {
    delivered = new WeakSet();
    omStateDeliveryByRun.set(messageList, delivered);
  }
  delivered.add(engine);
}

/** Whether a state processor for this engine ran earlier in this run's chain, before the OM processor. */
export function hasOMStateDelivery(messageList: object, engine: ObservationalMemory): boolean {
  return omStateDeliveryByRun.get(messageList)?.has(engine) ?? false;
}

/**
 * Runs ahead of the OM processor Memory adds, to record that this chain delivers the engine's extracted values.
 * The state processor itself runs after the OM processor, so its values include what this step observed.
 */
export class ObservationalMemoryStatePairing implements Processor<typeof OBSERVATIONAL_MEMORY_STATE_PAIRING_ID> {
  readonly id = OBSERVATIONAL_MEMORY_STATE_PAIRING_ID;

  constructor(private readonly engine: ObservationalMemory) {}

  processInputStep({ messageList }: ProcessInputStepArgs): MessageList {
    markOMStateDelivery(messageList, this.engine);
    return messageList;
  }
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

  constructor(readonly engine: ObservationalMemory) {}

  // Records the delivery for an OM processor that runs later in the chain, such as one the user configured.
  processInputStep({ messageList }: ProcessInputStepArgs): MessageList {
    markOMStateDelivery(messageList, this.engine);
    return messageList;
  }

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
