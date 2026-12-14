import type { TraceQueryKeysetTraceResponse, TraceQueryResponse } from '@mastra/client-js';

export const firstTraceQueryPage: TraceQueryKeysetTraceResponse = {
  traces: [
    {
      traceId: 'trace-a',
      rootSpanId: 'span-a',
      name: 'Agent run',
      entityId: null,
      parentSpanId: null,
      createdAt: '2026-09-01T10:00:00Z',
      metadata: null,
      inputPreview: null,
      outputPreview: null,
      errorPreview: null,
      threadId: null,
      resourceId: null,
      startedAt: '2026-09-01T10:00:00Z',
      endedAt: '2026-09-01T10:01:00Z',
      entityName: 'assistant',
      entityType: 'agent',
      environment: null,
      status: 'success',
    },
  ],
  page: { next: 'cursor-a' },
};

export const lastTraceQueryPage: TraceQueryKeysetTraceResponse = {
  traces: firstTraceQueryPage.traces.map(trace => ({ ...trace, traceId: 'trace-b', rootSpanId: 'span-b' })),
  page: { next: null },
};

const [baseTrace] = firstTraceQueryPage.traces;
if (!baseTrace) throw new Error('Expected a trace fixture');

/** One finished and one failed run, each carrying the server's output and error previews. */
type TraceQueryDeltaResponse = Extract<TraceQueryResponse, { delta: unknown }>;

/** A delta poll answer: the traces since the previous cursor and the cursor to send next. */
export const traceQueryDeltaBatch = (
  deltaCursor: string,
  traces: TraceQueryDeltaResponse['traces'] = [],
): TraceQueryDeltaResponse => ({ traces, delta: { limit: 100, hasMore: false }, deltaCursor });

/** A run that started after the list loaded. */
export const freshTrace: TraceQueryKeysetTraceResponse['traces'][number] = {
  ...baseTrace,
  traceId: 'trace-fresh',
  rootSpanId: 'span-fresh',
  startedAt: '2026-09-01T11:00:00Z',
  createdAt: '2026-09-01T11:00:00Z',
  endedAt: '2026-09-01T11:01:00Z',
};
