import { describeSpanError } from '@mastra/core/observability';
import type { SpanRecord } from '../types';
import { asCoreSpan } from './span-payload/span-payload-registry';
import { TraceErrorSummary } from './trace-error-summary';

export interface TraceErrorPreviewProps {
  /** The stored preview of the error, as the list row carries it. */
  errorPreview: string;
}

/** The stored preview of a failed span's error: what the list knows before the span record arrives. */
export function TraceErrorPreview({ errorPreview }: TraceErrorPreviewProps) {
  return <TraceErrorSummary name="Error" message={errorPreview} />;
}

export interface TraceErrorDetailsProps extends TraceErrorPreviewProps {
  /** The failed span's record (`getSpan`), loaded by the host. */
  span: SpanRecord;
}

/** The full error of a failed span, from its record; the stored preview when the record holds none. */
export function TraceErrorDetails({ span, errorPreview }: TraceErrorDetailsProps) {
  const error = describeSpanError(asCoreSpan(span));
  if (!error) return <TraceErrorPreview errorPreview={errorPreview} />;
  return <TraceErrorSummary name={error.name ?? 'Error'} message={error.message} />;
}

/** The stored preview, saying the span record behind it could not be loaded. */
export function TraceErrorDetailsError({ errorPreview }: TraceErrorPreviewProps) {
  return <TraceErrorSummary name="Error" message={errorPreview} notice="Couldn't load the full error." />;
}

/** The stored preview while the host loads the span record behind it. */
export function TraceErrorDetailsSkeleton({ errorPreview }: TraceErrorPreviewProps) {
  return (
    <div role="status" aria-label="Loading the full error">
      <TraceErrorSummary name="Error" message={errorPreview} notice="Loading the full error…" />
    </div>
  );
}
