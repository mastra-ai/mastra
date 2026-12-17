import { MastraCompositeStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';
import { ObservationalMemory } from '@mastra/memory/processors';
import type { ObservationalMemoryConfig } from '@mastra/memory/processors';

import type { PersistableInMemoryMemory } from './persistable-inmemory';

/**
 * Memory backed by a benchmark-built observational-memory engine.
 *
 * Memory normally builds its own engine from `options.observationalMemory`, but that config does not
 * expose engine-only settings such as `obscureThreadIds`, which the benchmark needs so LongMemEval
 * session IDs (e.g. `answer_…`) never reach the model. Memory still wires the engine into the agent
 * through its regular processors, so the benchmark exercises the same pipeline as production.
 */
export class BenchmarkOMMemory extends Memory {
  readonly engine: ObservationalMemory;

  constructor(storage: PersistableInMemoryMemory, config: Omit<ObservationalMemoryConfig, 'storage' | 'memory'>) {
    super({
      storage: new MastraCompositeStore({ id: 'benchmark-om', domains: { memory: storage } }),
      // Only switches OM on; the engine below carries the actual settings.
      options: { observationalMemory: true },
    });
    this.engine = new ObservationalMemory({ ...config, storage, memory: this });
  }

  override get omEngine(): Promise<ObservationalMemory | null> {
    return Promise.resolve(this.engine);
  }
}
