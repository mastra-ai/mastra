import { useContext } from 'react';
import {
  NOOP_OBSERVATIONAL_MEMORY_VALUE,
  ObservationalMemoryContext,
} from './agent-observational-memory-context-value';
import type { ObservationalMemoryContextValue } from './agent-observational-memory-context-value';

/** The stream's observational memory state; inert outside an `ObservationalMemoryProvider`. */
export function useObservationalMemoryContext(): ObservationalMemoryContextValue {
  return useContext(ObservationalMemoryContext) ?? NOOP_OBSERVATIONAL_MEMORY_VALUE;
}
