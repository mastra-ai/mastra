import type { ModelResponsePart } from './types/tracing';

/**
 * Rich output parts captured on an accepted model step snapshot, for the
 * durable handoff that rebuilds the step span with a replacement output.
 */
export function getResponsePartsFromSpanSnapshot(snapshot: unknown): ModelResponsePart[] | undefined {
  const parts = (snapshot as { output?: { responseParts?: unknown } } | undefined)?.output?.responseParts;
  return Array.isArray(parts) && parts.length > 0 ? (parts as ModelResponsePart[]) : undefined;
}

export function withResponseParts<T extends Record<string, unknown>>(
  output: T,
  snapshot: unknown,
): T & { responseParts?: ModelResponsePart[] } {
  const responseParts = getResponsePartsFromSpanSnapshot(snapshot);
  return responseParts ? { ...output, responseParts } : output;
}
