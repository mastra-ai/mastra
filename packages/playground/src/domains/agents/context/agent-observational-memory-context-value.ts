import { createContext } from 'react';

/** Progress data streamed from OM in real-time (maps to DataOmStatusPart) */
export interface OmProgressData {
  windows: {
    active: {
      messages: { tokens: number; threshold: number };
      observations: { tokens: number; threshold: number };
    };
    buffered: {
      observations: {
        chunks: number;
        messageTokens: number;
        projectedMessageRemoval: number;
        observationTokens: number;
        status: 'idle' | 'running' | 'complete';
      };
      reflection: {
        inputObservationTokens: number;
        observationTokens: number;
        status: 'idle' | 'running' | 'complete';
      };
    };
  };
  recordId: string;
  threadId: string;
  stepNumber: number;
  generationCount: number;
}

export interface ObservationalMemoryContextValue {
  /** Whether an observation is currently in progress (from streaming) */
  isObservingFromStream: boolean;
  /** Set observation in progress state */
  setIsObservingFromStream: (value: boolean) => void;
  /** Whether a reflection is currently in progress (from streaming) */
  isReflectingFromStream: boolean;
  /** Set reflection in progress state */
  setIsReflectingFromStream: (value: boolean) => void;
  /** Signal that new observations landed, e.g. when a stream finishes */
  signalObservationsUpdated: () => void;
  /** Calls the listener each time observations are signalled; returns the unsubscribe function */
  onObservationsUpdated: (listener: () => void) => () => void;
  /** Real-time progress data from streaming */
  streamProgress: OmProgressData | null;
  /** Update progress data from stream */
  setStreamProgress: (data: OmProgressData | null) => void;
  /** Set of cycleIds that have been activated (for updating buffering badges) */
  activatedCycleIds: Set<string>;
  /** Mark a cycleId as activated */
  markCycleIdActivated: (cycleId: string) => void;
}

export const ObservationalMemoryContext = createContext<ObservationalMemoryContextValue | null>(null);

/** What a component reads outside an `ObservationalMemoryProvider`: nothing streams, and nothing is signalled. */
export const NOOP_OBSERVATIONAL_MEMORY_VALUE: ObservationalMemoryContextValue = {
  isObservingFromStream: false,
  setIsObservingFromStream: () => {},
  isReflectingFromStream: false,
  setIsReflectingFromStream: () => {},
  signalObservationsUpdated: () => {},
  onObservationsUpdated: () => () => {},
  streamProgress: null,
  setStreamProgress: () => {},
  activatedCycleIds: new Set<string>(),
  markCycleIdActivated: () => {},
};
