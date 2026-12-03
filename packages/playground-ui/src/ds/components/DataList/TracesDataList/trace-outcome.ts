import type { BadgeVariant } from '@/ds/components/Badge';

export interface TraceOutcomeBadge {
  label: string;
  variant: BadgeVariant;
}

/**
 * How each outcome a runtime records (`SPAN_OUTCOMES` in `@mastra/core/observability`) reads as a badge.
 * Trace lists and the trace panel both read it, so a run shows the same way in each.
 */
const TRACE_OUTCOME_BADGES: Record<string, TraceOutcomeBadge> = {
  success: { label: 'OK', variant: 'success' },
  error: { label: 'ERR', variant: 'destructive' },
  abort: { label: 'Abort', variant: 'warning' },
  interrupted: { label: 'Interrupted', variant: 'warning' },
  limit: { label: 'Limit', variant: 'orange' },
  blocked: { label: 'Blocked', variant: 'orange' },
  suspend: { label: 'Suspend', variant: 'info' },
  unknown: { label: 'Unknown', variant: 'neutral' },
};

/** The badge of a recorded outcome; one no runtime of ours records (a custom producer's) reads as itself. */
export function getTraceOutcomeBadge(outcome: string): TraceOutcomeBadge {
  return TRACE_OUTCOME_BADGES[outcome.toLowerCase()] ?? { label: outcome, variant: 'neutral' };
}

/** A `stopReasonContext` value as text: strings as they are, anything else as JSON. */
export function formatStopReasonContextValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}
