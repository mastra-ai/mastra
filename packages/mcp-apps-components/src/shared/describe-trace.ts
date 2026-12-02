import type { LightSpanRecord } from '@mastra/playground-ui/domains/traces/types';

function errorMessage(span: LightSpanRecord): string | undefined {
  const { error } = span;
  if (error === undefined || error === null) return undefined;
  const message = typeof error === 'object' && 'message' in error ? error.message : error;
  return typeof message === 'string' ? message.slice(0, 300) : 'unknown error';
}

function spanOutcome(span: LightSpanRecord): string {
  const error = errorMessage(span);
  if (error) return `failed: ${error}`;
  if (span.endedAt) return 'succeeded';
  return 'still running';
}

function spanDuration(span: LightSpanRecord): string | undefined {
  if (!span.endedAt) return undefined;
  const ms = Date.parse(String(span.endedAt)) - Date.parse(String(span.startedAt));
  if (Number.isNaN(ms)) return undefined;
  return `took ${ms}ms`;
}

/** A span as one line: its type and name, whether it failed, and how long it took. */
function describeSpan(span: LightSpanRecord): string {
  return [`${span.spanType} "${span.name}" (span ${span.spanId})`, spanOutcome(span), spanDuration(span)]
    .filter(Boolean)
    .join(', ');
}

/** What the model hears about the open trace, and what "Ask" asks it. */
export function describeTrace(traceId: string, spans: LightSpanRecord[], selected: LightSpanRecord | undefined) {
  const root = spans.find(span => span.parentSpanId == null);
  const failed = spans.filter(span => errorMessage(span));
  const context = [
    `They're viewing trace ${traceId}${root ? `, whose root is ${describeSpan(root)}` : ''}. It has ${spans.length} spans${failed.length ? `, ${failed.length} of them failed` : ''}.`,
    selected && `The span open beside it is ${describeSpan(selected)}.`,
  ]
    .filter(Boolean)
    .join(' ');
  const prompt = selected
    ? `Look into the ${describeSpan(selected)} in trace ${traceId}. What did it do${errorMessage(selected) ? ', and why did it fail' : ''}?`
    : `Look into trace ${traceId}. Summarize what happened${failed.length ? ' and why it failed' : ''}.`;
  return { context, prompt };
}
