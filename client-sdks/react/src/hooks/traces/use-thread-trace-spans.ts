import { useQueries } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import { traceSpansQueryOptions } from './use-trace-spans';
import type { TraceSpansData } from './use-trace-spans';

/** One turn of a thread: a trace and the spans its `getTrace` returned. */
export interface ThreadTurnSpans {
  traceId: string;
  /** Every span of the trace with its payload. */
  spans?: TraceSpansData['spans'];
  isLoading: boolean;
  error?: unknown;
}

/**
 * The spans of each trace of a thread, through the shared `trace-spans` cache, lined up with `traceIds`.
 * Passive like the rows they back: each trace loads once, and refreshes are left to the open span's trace.
 */
export function useThreadTraceSpans(traceIds: string[]): ThreadTurnSpans[] {
  const client = useMastraClient();

  return useQueries({
    queries: traceIds.map(traceId => ({
      ...traceSpansQueryOptions(client, traceId),
      refetchOnMount: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    })),
    combine: results =>
      traceIds.map((traceId, index) => {
        const result = results[index];
        return {
          traceId,
          spans: result?.data?.spans,
          isLoading: result?.isLoading ?? true,
          error: result?.error ?? undefined,
        };
      }),
  });
}
