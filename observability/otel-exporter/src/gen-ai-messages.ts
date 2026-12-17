/**
 * Utilities for converting Mastra messages to OpenTelemetry gen_ai message format
 * Based on OpenTelemetry GenAI semantic conventions
 * @see https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/#gen-ai-input-messages
 * @see https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-input-messages.json
 */

/**
 * Type representation of a gen_ai chat message part
 */
type GenAIMessagePart =
  | {
      type: 'text';
      content: string;
    }
  | {
      type: 'tool_call';
      id: string;
      name: string;
      arguments: string;
    }
  | {
      type: 'tool_call_response';
      id: string;
      name: string;
      response: string;
    }
  | {
      type: 'reasoning';
      content: string;
    }
  | {
      type: 'server_tool_call';
      id: string;
      name: string;
      server_tool_call: { type: string; arguments: string };
    }
  | {
      type: 'server_tool_call_response';
      id: string;
      server_tool_call_response: { type: string; response: string; is_error?: true };
    };

/**
 * Type representation of a gen_ai chat message
 */
type GenAIMessage = {
  role: string;
  parts: GenAIMessagePart[];
  /** Required on output messages, absent on input messages. */
  finish_reason?: string;
};

/**
 * Assumed type representation of a Mastra message content type
 */
type MastraMessagePart =
  | {
      type: 'text';
      text: string;
    }
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown }
  | { type: 'tool-result'; toolCallId: string; toolName: string; output: { value: unknown } };

/**
 * Assumed type representation of a Mastra message
 */
type MastraMessage = {
  role: string;
  content: MastraMessagePart[] | string;
};

const isMastraMessagePart = (p: unknown): p is MastraMessagePart => {
  return (
    typeof p === 'object' &&
    p != null &&
    'type' in p &&
    (p.type === 'text' || p.type === 'tool-call' || p.type === 'tool-result') &&
    ((p.type === 'text' && 'text' in p) ||
      (p.type === 'tool-call' && 'toolCallId' in p && 'toolName' in p && 'input' in p) ||
      (p.type === 'tool-result' && 'toolCallId' in p && 'toolName' in p && 'output' in p))
  );
};

const isMastraMessage = (m: unknown): m is MastraMessage => {
  return (
    typeof m === 'object' &&
    m != null &&
    'role' in m &&
    'content' in m &&
    (typeof m.content === 'string' || (Array.isArray(m.content) && m.content.every(isMastraMessagePart)))
  );
};

/**
 * Convert an Input/Output string from a MastraSpan into a jsonified string that adheres to
 * OpenTelemetry gen_ai.input.messages and gen_ai.output.messages schema.
 * If parsing fails at any step, the original inputOutputString is returned unmodified.
 *
 * This conversion is best effort; It assumes a consistent shape for mastra messages, and converts
 * into the gen_ai input and output schemas as of October 20th, 2025.
 *
 * @see https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/#gen-ai-input-messages
 * @see https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-input-messages.json
 * @see https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/#gen-ai-output-messages
 * @see https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-output-messages.json
 *
 * @param inputOutputString a jsonified string that contains messages adhering to what appears to be
 * Mastra's message shape.
 * @returns a jsonified string that contains messages adhering to the OpenTelemetry gen_ai.input.messages and gen_ai.output.messages schema.
 * If parsing fails at any step, the original inputOutputString is returned unmodified.
 */
const toGenAIMessage = (m: MastraMessage, finishReason?: string): GenAIMessage => {
  const parts: GenAIMessagePart[] = Array.isArray(m.content)
    ? m.content.map((c): GenAIMessagePart => {
        switch (c.type) {
          case 'text':
            return { type: 'text', content: c.text };
          case 'tool-call':
            return { type: 'tool_call', id: c.toolCallId, name: c.toolName, arguments: JSON.stringify(c.input) };
          case 'tool-result':
            return {
              type: 'tool_call_response',
              id: c.toolCallId,
              name: c.toolName,
              response: JSON.stringify(c.output.value),
            };
        }
      })
    : [{ type: 'text', content: m.content }];
  return withFinishReason({ role: m.role, parts }, finishReason);
};

/**
 * Model output as recorded on MODEL_STEP / MODEL_INFERENCE spans: `{ text, toolCalls }`.
 * A tool-only step has `text: ''` and one or more tool calls. MODEL_INFERENCE also
 * records `reasoningText` and the `toolResults` of provider-executed tools.
 */
type MastraModelOutput = {
  text?: unknown;
  toolCalls?: unknown;
  reasoningText?: unknown;
  toolResults?: unknown;
};

const toGenAIOutputMessage = (output: MastraModelOutput, finishReason?: string): GenAIMessage => {
  const toolCalls = (Array.isArray(output.toolCalls) ? output.toolCalls : []).filter(
    (call): call is Record<string, unknown> => typeof call === 'object' && call != null,
  );
  const text = typeof output.text === 'string' ? output.text : undefined;
  const responses = (Array.isArray(output.toolResults) ? output.toolResults : []).map(result => {
    const r = (result ?? {}) as { toolCallId?: unknown; toolName?: unknown; result?: unknown; isError?: unknown };
    return {
      type: 'server_tool_call_response' as const,
      id: String(r.toolCallId ?? ''),
      server_tool_call_response: {
        type: String(r.toolName ?? ''),
        response: JSON.stringify(r.result),
        ...(r.isError === true && { is_error: true as const }),
      },
    };
  });
  // A result the provider delivers in a later call than its tool call opens that response.
  const parts: GenAIMessagePart[] = responses.filter(r => !toolCalls.some(call => call.toolCallId === r.id));
  if (typeof output.reasoningText === 'string' && output.reasoningText.length > 0) {
    parts.push({ type: 'reasoning', content: output.reasoningText });
  }
  // The output holds no part order. A provider runs its tools before the model writes the
  // answer, and the model asks for client tools after its text.
  const clientCalls: GenAIMessagePart[] = [];
  for (const call of toolCalls) {
    const id = String(call.toolCallId ?? '');
    const name = String(call.toolName ?? '');
    const args = JSON.stringify(call.args ?? call.input);
    if (call.providerExecuted !== true) {
      clientCalls.push({ type: 'tool_call', id, name, arguments: args });
      continue;
    }
    parts.push({ type: 'server_tool_call', id, name, server_tool_call: { type: name, arguments: args } });
    parts.push(...responses.filter(r => r.id === id));
  }
  // Keep the text part unless it is empty and the step was tool-only.
  if (text !== undefined && (text.length > 0 || toolCalls.length === 0)) {
    parts.push({ type: 'text', content: text });
  }
  parts.push(...clientCalls);
  return withFinishReason({ role: 'assistant', parts }, finishReason);
};

const withFinishReason = (message: GenAIMessage, finishReason: string | undefined): GenAIMessage =>
  finishReason === undefined ? message : { ...message, finish_reason: finishReason };

/** Returns `undefined` when the value is not in a shape that maps to messages. */
const convert = (inputOutputString: string, finishReason?: string): string | undefined => {
  try {
    const parsedIO = JSON.parse(inputOutputString) as unknown;
    if (typeof parsedIO !== 'object' || parsedIO == null) {
      return undefined;
    }
    // A bare message list: the shallow prompt preview recorded on
    // MODEL_STEP / MODEL_INFERENCE spans.
    if (Array.isArray(parsedIO)) {
      return parsedIO.every(isMastraMessage)
        ? JSON.stringify(parsedIO.map(m => toGenAIMessage(m, finishReason)))
        : undefined;
    }
    // Model output `{ text, toolCalls }` becomes one assistant message with a
    // text part and a tool_call part per tool call.
    if ('text' in parsedIO || 'toolCalls' in parsedIO) {
      return JSON.stringify([toGenAIOutputMessage(parsedIO as MastraModelOutput, finishReason)]);
    }
    // if the IO contains messages, convert them to gen_ai messages
    if ('messages' in parsedIO && Array.isArray(parsedIO.messages)) {
      return JSON.stringify(
        (parsedIO.messages as unknown[]).map(m => (isMastraMessage(m) ? toGenAIMessage(m, finishReason) : m)),
      );
    }
    return undefined;
  } catch {
    return undefined;
  }
};

// Mastra records AI SDK finish reasons. The output messages schema spells these two differently.
const GENAI_FINISH_REASONS: Record<string, string> = { 'tool-calls': 'tool_call', 'content-filter': 'content_filter' };

/**
 * Convert model output to `gen_ai.output.messages`. Each output message must carry a
 * `finish_reason`, so an unrecorded reason is sent as `unknown`, as Mastra's loop does.
 */
export const convertMastraOutputToGenAIMessages = (outputString: string, finishReason: string | undefined): string => {
  const reason = finishReason ? (GENAI_FINISH_REASONS[finishReason] ?? finishReason) : 'unknown';
  return (
    convert(outputString, reason) ??
    JSON.stringify([withFinishReason({ role: 'assistant', parts: [{ type: 'text', content: outputString }] }, reason)])
  );
};

export const convertMastraMessagesToGenAIMessages = (inputString: string): string =>
  convert(inputString) ?? inputString;
