import type { Tool, ToolSet } from '@internal/ai-sdk-v5';
import { getProviderToolName, isProviderTool } from './toolchecks';

/**
 * Find a provider-defined tool by its model-facing name.
 */
export function findProviderToolByName(tools: ToolSet | undefined, toolName: string): Tool | undefined {
  if (!tools) return undefined;
  return Object.values(tools).find(
    t => isProviderTool(t) && (getProviderToolName(t.id) === toolName || (t as any).name === toolName),
  );
}

/**
 * Infers the providerExecuted flag for a tool call.
 *
 * When the raw stream from doStream doesn't include providerExecuted on a tool-call,
 * we infer it based on the tool definition:
 * - Provider tools with a custom execute → providerExecuted: false (user handles execution)
 * - Provider tools without execute → providerExecuted: true (provider handles execution)
 * - Regular function tools → leave as undefined
 */
export function inferProviderExecuted(providerExecuted: boolean | undefined, tool: unknown): boolean | undefined {
  if (providerExecuted !== undefined) return providerExecuted;
  if (!isProviderTool(tool)) return undefined;
  const hasExecute =
    typeof tool === 'object' && tool !== null && 'execute' in tool && typeof (tool as any).execute === 'function';
  return !hasExecute;
}

/**
 * Effective hosted status of a final, non-preliminary tool result. Providers
 * may omit `providerExecuted` on a result, especially when the result arrives
 * in a later model call, so fall back to the tool definition and then to the
 * classification persisted with the original call.
 */
export function resolveToolResultProviderExecuted({
  providerExecuted,
  inferred,
  hasPendingProviderCall,
  persistedProviderExecuted,
}: {
  providerExecuted?: boolean;
  inferred?: boolean;
  hasPendingProviderCall?: boolean;
  persistedProviderExecuted?: boolean;
}): boolean {
  if (providerExecuted !== undefined) return providerExecuted;
  if (inferred !== undefined) return inferred;
  if (hasPendingProviderCall) return true;
  if (persistedProviderExecuted !== undefined) return persistedProviderExecuted;
  return false;
}

/** Read the hosted classification saved with the tool call in message history. */
export function findPersistedToolCallProviderExecuted(
  messageList: { get: { all: { db: () => Array<{ content?: { parts?: unknown[] } }> } } },
  toolCallId: string,
): boolean | undefined {
  for (const message of messageList.get.all.db()) {
    const parts = message.content?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts as Array<Record<string, any>>) {
      if (part?.type !== 'tool-invocation' || part.toolInvocation?.toolCallId !== toolCallId) continue;
      if (part.providerExecuted === true) return true;
      if (part.providerExecuted === false) return false;
    }
  }
  return undefined;
}
