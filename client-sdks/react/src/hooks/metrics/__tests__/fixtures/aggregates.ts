import type { AggregateSpansResponse, AggregateTracesResponse } from '@mastra/client-js';

export const emptyTraceAggregate: AggregateTracesResponse = { rows: [], truncated: false };

export const emptySpanAggregate: AggregateSpansResponse = { rows: [], truncated: false };
