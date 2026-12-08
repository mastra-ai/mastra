import type { ReactNode } from 'react';
import { useCallback, useState } from 'react';
import { ObservationalMemoryContext } from './agent-observational-memory-context-value';
import type { OmProgressData } from './agent-observational-memory-context-value';

/** Tells whoever shows observations that new ones landed. */
function createObservationsSignal() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit() {
      for (const listener of listeners) listener();
    },
  };
}

export function ObservationalMemoryProvider({ children }: { children: ReactNode }) {
  const [isObservingFromStream, setIsObservingFromStream] = useState(false);
  const [isReflectingFromStream, setIsReflectingFromStream] = useState(false);
  const [observationsSignal] = useState(createObservationsSignal);
  const [streamProgress, setStreamProgress] = useState<OmProgressData | null>(null);
  const [activatedCycleIds, setActivatedCycleIds] = useState<Set<string>>(new Set());

  // Kept stable: the chat's initial-scan effect lists it as a dependency and calls it.
  const markCycleIdActivated = useCallback((cycleId: string) => {
    setActivatedCycleIds(prev => new Set([...prev, cycleId]));
  }, []);

  return (
    <ObservationalMemoryContext.Provider
      value={{
        isObservingFromStream,
        setIsObservingFromStream,
        isReflectingFromStream,
        setIsReflectingFromStream,
        signalObservationsUpdated: observationsSignal.emit,
        onObservationsUpdated: observationsSignal.subscribe,
        streamProgress,
        setStreamProgress,
        activatedCycleIds,
        markCycleIdActivated,
      }}
    >
      {children}
    </ObservationalMemoryContext.Provider>
  );
}
