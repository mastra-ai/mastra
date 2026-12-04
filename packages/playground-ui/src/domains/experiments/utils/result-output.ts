import type { DatasetExperimentResult } from '@mastra/client-js';

/** Minimal shape needed to read output text and errors; review items may omit target info. */
export type ResultOutputSource = {
  targetType?: DatasetExperimentResult['targetType'];
  output?: unknown;
  error?: unknown;
};

function readString(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object' || !(key in value)) return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' && field ? field : undefined;
}

/** Agent and agent-controller text output; undefined for other targets or empty text. */
export function getResultOutputText(result: ResultOutputSource): string | undefined {
  if (result.targetType !== 'agent' && result.targetType !== 'agent-controller') return undefined;
  return readString(result.output, 'text');
}

/**
 * One-line output for list cells. Agent and agent-controller results show their text; results with no target type
 * (e.g. submitted externally) fall back to the raw string or compact JSON.
 */
export function getResultOutputPreview(result: ResultOutputSource): string | undefined {
  if (result.targetType) return getResultOutputText(result);
  const { output } = result;
  if (output === null || output === undefined || output === '') return undefined;
  return typeof output === 'string' ? output : JSON.stringify(output);
}

/** Output/Error list columns, each included only when some result has a value for it. */
export function getOptionalResultColumns(results: ResultOutputSource[]) {
  const columns: { name: string; label: string; size: string }[] = [];
  if (results.some(r => getResultOutputPreview(r))) columns.push({ name: 'output', label: 'Output', size: '20rem' });
  if (results.some(r => getResultErrorMessage(r))) columns.push({ name: 'error', label: 'Error', size: '20rem' });
  return columns;
}

/** Top-level error message, falling back to the agent output's error. */
export function getResultErrorMessage(result: ResultOutputSource): string | undefined {
  const topLevel = readString(result.error, 'message');
  if (topLevel) return topLevel;
  if (result.targetType !== 'agent' || !result.output || typeof result.output !== 'object') return undefined;
  return readString((result.output as Record<string, unknown>).error, 'message');
}

export type ResultToolCall = { toolName: string; args?: unknown; result?: unknown; isError?: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Stream chunks keep the call details in `payload`; read them from there. */
function chunkPayloads(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(chunk => (isRecord(chunk) && isRecord(chunk.payload) ? [chunk.payload] : []));
}

/** Agent tool calls in call order, each joined with its result by `toolCallId`. */
export function getResultToolCalls(result: ResultOutputSource): ResultToolCall[] {
  if (result.targetType !== 'agent' || !isRecord(result.output)) return [];
  const results = new Map(chunkPayloads(result.output.toolResults).map(payload => [payload.toolCallId, payload]));
  return chunkPayloads(result.output.toolCalls).flatMap(call => {
    if (typeof call.toolName !== 'string') return [];
    const toolResult = results.get(call.toolCallId);
    return [
      {
        toolName: call.toolName,
        args: call.args,
        ...(toolResult && { result: toolResult.result, isError: toolResult.isError === true }),
      },
    ];
  });
}

/**
 * Explains an agent result that called tools but never wrote a final text, typically because it
 * hit its step limit. Undefined when there is text, an error, or no tool calls.
 */
export function getMissingTextNotice(result: ResultOutputSource): string | undefined {
  if (getResultOutputText(result) || getResultErrorMessage(result)) return undefined;
  const count = getResultToolCalls(result).length;
  if (count === 0) return undefined;
  return `No final text response after ${count} tool ${count === 1 ? 'call' : 'calls'}`;
}
