import type { SpanRecord } from '@mastra/playground-ui/domains/traces/types';
import type { App } from '@modelcontextprotocol/ext-apps';
import { callTool } from './mcp-app';

function isSpanRecord(value: unknown): value is SpanRecord {
  if (typeof value !== 'object' || value === null) return false;
  return (
    'traceId' in value &&
    typeof value.traceId === 'string' &&
    'spanId' in value &&
    typeof value.spanId === 'string' &&
    'name' in value &&
    typeof value.name === 'string'
  );
}

/** A span's record through `get_span`, which answers either `{ span }` or the span itself; `span` is absent when not found. */
export async function loadSpan(app: App, traceId: string, spanId: string): Promise<{ span?: SpanRecord }> {
  const result = await callTool(app, 'get_span', { traceId, spanId });
  if (typeof result === 'object' && result !== null && 'span' in result && isSpanRecord(result.span)) {
    return { span: result.span };
  }
  if (isSpanRecord(result)) return { span: result };
  return {};
}
