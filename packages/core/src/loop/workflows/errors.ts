export class ToolNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolNotFoundError';
  }
}

/**
 * Model-facing text for a call to a tool that is not offered this step. When a
 * tool-search meta-tool is offered, the requested tool may exist but still need
 * discovery or loading, so point the model at the meta-tool that can recover.
 */
export function formatToolNotFoundMessage(toolName: string, availableToolNames: string[]): string {
  const availableToolsStr = availableToolNames.length > 0 ? ` Available tools: ${availableToolNames.join(', ')}.` : '';
  let message = `Tool "${toolName}" not found.${availableToolsStr} Call tools by their exact name only — never add prefixes, namespaces, or colons.`;
  if (availableToolNames.includes('load_tool')) {
    message +=
      ' If the tool you need has not been loaded yet, call load_tool with its name first, then call it in the next step.';
    if (availableToolNames.includes('search_tools')) {
      message += ' Call search_tools with a keyword to discover tools you can load.';
    }
  } else if (availableToolNames.includes('search_tools')) {
    message +=
      ' If the tool you need has not been loaded yet, call search_tools with a keyword first and follow the instructions in its result.';
  }
  return message;
}

/**
 * Plain shape an Error gets reduced to when it crosses the evented engine's
 * pubsub boundary. `JSON.stringify(error)` returns `{}` since `name`, `message`,
 * and `stack` live on the prototype, so we capture them explicitly — plus any
 * extra enumerable own properties (e.g. AssertionError's `actual`/`expected`) —
 * and reify on the consumer side.
 */
export type SerializedError = { name: string; message: string; stack?: string } & Record<string, unknown>;

const RESERVED_KEYS = new Set(['name', 'message', 'stack']);

export function serializeToolError(error: unknown): SerializedError {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      ...Object.fromEntries(Object.entries(error).filter(([key]) => !RESERVED_KEYS.has(key))),
    };
  }
  if (error && typeof error === 'object') {
    const data = error as Record<string, unknown>;
    if (typeof data.message === 'string') {
      return {
        name: typeof data.name === 'string' ? data.name : 'Error',
        message: data.message,
        stack: typeof data.stack === 'string' ? data.stack : undefined,
        ...Object.fromEntries(Object.entries(data).filter(([key]) => !RESERVED_KEYS.has(key))),
      };
    }
  }
  return { name: 'Error', message: String(error) };
}

// Keep failed delegation transcripts reachable without putting their contents in model-facing error text.
export function getSubAgentErrorResult(
  error: unknown,
): { subAgentThreadId: string; subAgentResourceId?: string } | undefined {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    const code = 'id' in error ? error.id : 'code' in error ? error.code : undefined;
    if (code === 'AGENT_AGENT_TOOL_EXECUTION_FAILED' && 'details' in error) {
      const details = error.details;
      if (
        details &&
        typeof details === 'object' &&
        'subAgentThreadId' in details &&
        typeof details.subAgentThreadId === 'string'
      ) {
        return {
          subAgentThreadId: details.subAgentThreadId,
          ...('subAgentResourceId' in details && typeof details.subAgentResourceId === 'string'
            ? { subAgentResourceId: details.subAgentResourceId }
            : {}),
        };
      }
    }
    error = 'cause' in error ? error.cause : undefined;
  }
  return undefined;
}

export function deserializeToolError(value: unknown): Error {
  if (value instanceof Error) return value;
  const data = (value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined) ?? {};
  const message = typeof data.message === 'string' ? data.message : String(value);
  const error = new Error(message);
  if (typeof data.name === 'string' && data.name.length > 0) error.name = data.name;
  if (typeof data.stack === 'string') error.stack = data.stack;
  // Restore any extra enumerable own properties the original Error carried
  // (e.g. AssertionError's `actual`/`expected`). Reserved keys are already set above.
  for (const [key, val] of Object.entries(data)) {
    if (RESERVED_KEYS.has(key)) continue;
    (error as unknown as Record<string, unknown>)[key] = val;
  }
  return error;
}
