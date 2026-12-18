import type { IterationCompleteContext } from '../../agent/agent.types';
import { normalizeToolOutput } from '../../agent/message-list/utils/unwrap-legacy-tool-output';
import { getErrorFromUnknown } from '../../error';

interface IterationToolResult {
  id: string;
  name: string;
  output: unknown;
  /** Set when the engine kept the tool's error next to its result. */
  error?: unknown;
}

type IterationContextInput = Omit<IterationCompleteContext, 'toolCalls' | 'toolResults' | 'agentName'> & {
  agentName?: string;
  toolCalls: readonly unknown[];
  toolResults: readonly IterationToolResult[];
};

function toIterationToolResult({ id, name, output, error }: IterationToolResult) {
  const normalized = normalizeToolOutput(output);
  const failure = error ?? (normalized.isError ? normalized.output : undefined);
  if (failure === undefined) {
    return { id, name, result: normalized.output };
  }
  const toolError = getErrorFromUnknown(failure);
  // A failed tool's result is the error text the model was given.
  return { id, name, result: normalized.output ?? toolError.message, error: toolError };
}

/** The context every engine passes to `onIterationComplete`. */
export function buildIterationCompleteContext({
  toolCalls,
  toolResults,
  agentName,
  ...context
}: IterationContextInput): IterationCompleteContext {
  return {
    ...context,
    agentName: agentName || context.agentId,
    toolCalls: toolCalls.map((tc: any) => ({
      id: tc.toolCallId || tc.id || '',
      name: tc.toolName || tc.name || '',
      args: (tc.args || {}) as Record<string, unknown>,
    })),
    toolResults: toolResults.map(toIterationToolResult),
  };
}
