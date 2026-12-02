import { createContext, useContext } from 'react';
import type { TracePanelSpan } from '../../trace-panel';

/*
 * The specs' transport for a trace's spans: what a host's data hook returns. A spec holds the request in
 * flight by wrapping the panel in `<TraceInFlight inFlight>`, then lands it by re-rendering with
 * `inFlight={false}` around the same tree, so the panel stays mounted across the two.
 */

export const TraceInFlightContext = createContext(false);

export type FixtureTrace = { isLoading: true; spans?: undefined } | { isLoading: false; spans?: TracePanelSpan[] };

/** The trace as the host's data hook hands it over: loading while in flight, then the spans. */
export function useFixtureTrace(spans: TracePanelSpan[] | undefined): FixtureTrace {
  const inFlight = useContext(TraceInFlightContext);
  if (inFlight) return { isLoading: true };
  return { isLoading: false, spans };
}
