import type { MastraMemory } from '../memory/memory';
import type { MemoryConfig } from '../memory/types';

/**
 * Run-level save guards read `memoryConfig.readOnly` from the call options only, so a
 * `readOnly` set on the Memory constructor has to be folded in here. An explicit per-call
 * value still wins.
 */
export function withMemoryReadOnlyDefault<T extends MemoryConfig | undefined>(
  memoryConfig: T,
  memory: MastraMemory | undefined,
): T | MemoryConfig {
  if (memoryConfig?.readOnly !== undefined || !memory?.getMergedThreadConfig().readOnly) return memoryConfig;
  return { ...memoryConfig, readOnly: true };
}
