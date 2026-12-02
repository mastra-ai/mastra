import type { LightSpanRecord } from '@mastra/playground-ui/domains/traces/types';
import type { App } from '@modelcontextprotocol/ext-apps';
import { callTool } from './mcp-app';

/** The built-in server's light trace (`get_trace`): every span's tree fields, paged by `nextOffset`. */
export type LightTrace = { traceId: string; spanCount: number; spans: LightSpanRecord[]; nextOffset?: number };

export function isLightTrace(value: unknown): value is LightTrace {
  if (typeof value !== 'object' || value === null) return false;
  return (
    'traceId' in value &&
    typeof value.traceId === 'string' &&
    'spanCount' in value &&
    typeof value.spanCount === 'number' &&
    'spans' in value &&
    Array.isArray(value.spans)
  );
}

/** The trace's first page through `get_trace`. */
export async function loadTrace(app: App, traceId: string): Promise<LightTrace> {
  const result = await callTool(app, 'get_trace', { traceId });
  if (!isLightTrace(result)) throw new Error('The tool returned no trace.');
  return result;
}

/** Every span of a trace once its later pages loaded, marked incomplete when some of them failed. */
export type LoadedTrace = { spans: LightSpanRecord[]; incomplete?: true };

/** Every span of `trace`, page by page, marked incomplete when it ends with fewer than `spanCount`. */
export async function loadRest(app: App, trace: LightTrace): Promise<LoadedTrace> {
  const spans = [...trace.spans];
  let offset = trace.nextOffset;
  while (offset !== undefined) {
    let page: unknown;
    try {
      page = await callTool(app, 'get_trace', { traceId: trace.traceId, offset });
    } catch {
      break;
    }
    if (!isLightTrace(page) || page.spans.length === 0) break;
    spans.push(...page.spans);
    offset = page.nextOffset;
  }
  return spans.length < trace.spanCount ? { spans, incomplete: true } : { spans };
}

/**
 * The spans to draw: the first page alone until the rest loads, then every span. While a trace handed again
 * reloads its pages (`reloading`), the spans loaded from the previous delivery stay, with the new first page
 * drawn over them, so no row disappears until the new pages land.
 */
export function spansToShow(trace: LightTrace, loaded: LoadedTrace | undefined, reloading: boolean): LightSpanRecord[] {
  if (!loaded) return trace.spans;
  if (!reloading) return loaded.spans;
  const fresh = new Map(trace.spans.map(span => [span.spanId, span]));
  const kept = loaded.spans.map(span => fresh.get(span.spanId) ?? span);
  const keptIds = new Set(kept.map(span => span.spanId));
  return [...kept, ...trace.spans.filter(span => !keptIds.has(span.spanId))];
}
