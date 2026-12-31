import type { ReactNode } from 'react';
import { TraceInFlightContext } from './use-fixture-trace';

/** Holds the specs' trace request in flight (`inFlight`), or lands it. */
export function TraceInFlight({ inFlight, children }: { inFlight: boolean; children: ReactNode }) {
  return <TraceInFlightContext.Provider value={inFlight}>{children}</TraceInFlightContext.Provider>;
}
