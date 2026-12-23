/** A span of the spans list: span ids are only unique within a trace, so the pair identifies it. */
export type SpanSelection = { traceId: string; spanId: string };
