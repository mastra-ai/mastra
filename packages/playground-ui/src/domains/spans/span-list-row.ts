import type { SpanRow } from '@mastra/react/hooks/traces';
import type { TracesListViewTrace } from '@/domains/traces/components/traces-list/traces-list-types';

const TOOL_SPAN_TYPES = new Set(['tool_call', 'mcp_tool_call']);

// The first `"key": value` of a JSON object, read off a preview that may be cut mid-way. A non-string
// value only counts once a `,` or `}` ends it, so a number cut short isn't shown as a smaller one.
const FIRST_ENTRY = /^\s*\{\s*"(?:[^"\\]|\\.)*"\s*:\s*("(?:[^"\\]|\\.)*"?|[^,}\s][^,}]*(?=[,}]))/;

function firstValue(preview: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(preview);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const value = Object.values(parsed)[0];
      if (value === undefined) return undefined;
      return typeof value === 'string' ? value : JSON.stringify(value);
    }
    return undefined;
  } catch {
    // Previews are cut to a length, so most large arguments are not valid JSON.
    const raw = FIRST_ENTRY.exec(preview)?.[1];
    // An array or object can't be read off a cut preview without a parser; keep the preview as it is.
    if (raw === undefined || raw.startsWith('[') || raw.startsWith('{')) return undefined;
    if (!raw.startsWith('"')) return raw.trim();
    // A complete string parses as it is; a cut one needs its closing quote.
    for (const candidate of [raw, `${raw}"`]) {
      try {
        return JSON.parse(candidate) as string;
      } catch {
        // try the next candidate
      }
    }
    return undefined;
  }
}

/** A tool call's input as `tool: first argument`, in place of its arguments' JSON. */
export function toolInputSummary(toolName: string, preview: string | null | undefined): string | undefined {
  if (!preview) return undefined;
  const value = firstValue(preview);
  if (value === undefined) return preview;
  const line = value.replace(/\s+/g, ' ').trim();
  return line ? `${toolName}: ${line}` : toolName;
}

// `entityName` is left out: the list's Name column prefers it over `name`, which would label every
// span of an agent with the agent's name instead of the span's own name.
export function spanToListRow(span: SpanRow): TracesListViewTrace {
  const isTool = TOOL_SPAN_TYPES.has(span.spanType);
  const toolName = span.entityName ?? span.entityId ?? span.name;
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    name: span.name,
    entityType: span.entityType,
    entityId: span.entityId,
    threadId: span.threadId,
    resourceId: span.resourceId,
    environment: span.environment,
    model: span.model,
    provider: span.provider,
    status: span.status,
    outcome: span.outcome,
    stopReason: span.stopReason,
    stopReasonContext: span.stopReasonContext,
    inputPreview: isTool ? toolInputSummary(toolName, span.inputPreview) : span.inputPreview,
    outputPreview: span.outputPreview ?? undefined,
    errorPreview: span.errorPreview ?? undefined,
    startedAt: span.startedAt,
    endedAt: span.endedAt,
    createdAt: span.startedAt,
    timeToFirstChunkMs: span.timeToFirstChunkMs,
    timeToFirstTokenMs: span.timeToFirstTokenMs,
  };
}
