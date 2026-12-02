import { useFullTrace } from './use-full-trace';

/** The full trace's spans, for the parts that only enrich their view with them (signal labels, tool results). */
export function useFullTraceSpans() {
  return useFullTrace().data?.spans;
}
