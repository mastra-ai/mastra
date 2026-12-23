/** Scripted models and stream helpers for the agent-level suites. */
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';

export type PromptMessage = { role: string; content: unknown };
export type ModelCall = { prompt: PromptMessage[]; tools: Array<{ name: string }> };

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/**
 * Streams `parts` with a gap before each one, as a real provider does. The agent runs a tool as soon
 * as its call arrives, before the step's message joins the conversation, and a stream handed over
 * all at once hides that ordering (#32731).
 */
function paced(parts: unknown[], gapMs = 10) {
  return new ReadableStream({
    async start(controller) {
      for (const part of parts) {
        await new Promise(resolve => setTimeout(resolve, gapMs));
        controller.enqueue(part);
      }
      controller.close();
    },
  });
}

/**
 * A model that calls `execute` with `code` on its first turn and answers once it sees a tool result.
 * Every request is recorded, so tests can check what the model was sent.
 */
export function programModel(code: string, toolCallId = 'call-exec') {
  const calls: ModelCall[] = [];
  const model = new MockLanguageModelV2({
    doStream: async (options: any) => {
      calls.push({ prompt: options.prompt, tools: options.tools ?? [] });
      const answered = (options.prompt as PromptMessage[]).some(message => message.role === 'tool');
      const parts = answered
        ? [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'done' },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: 'stop', usage },
          ]
        : [
            { type: 'tool-call', toolCallId, toolName: 'execute', input: JSON.stringify({ code }) },
            { type: 'finish', finishReason: 'tool-calls', usage },
          ];
      return {
        stream: paced([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `r-${calls.length}`, modelId: 'mock', timestamp: new Date(0) },
          ...parts,
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
  return { model, calls };
}

export type Turn = { text: string } | { toolCall: { id: string; name: string; input: unknown } };

/** A model whose every turn is chosen by `script` from the prompt it receives. */
export function scriptedModel(script: (prompt: PromptMessage[], callIndex: number) => Turn) {
  const calls: ModelCall[] = [];
  const model = new MockLanguageModelV2({
    doStream: async (options: any) => {
      calls.push({ prompt: options.prompt, tools: options.tools ?? [] });
      const turn = script(options.prompt, calls.length - 1);
      const parts =
        'text' in turn
          ? [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: turn.text },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage },
            ]
          : [
              {
                type: 'tool-call',
                toolCallId: turn.toolCall.id,
                toolName: turn.toolCall.name,
                input: JSON.stringify(turn.toolCall.input),
              },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ];
      return {
        stream: paced([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `r-${calls.length}`, modelId: 'mock', timestamp: new Date(0) },
          ...parts,
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
  return { model, calls };
}

/** How many tool results a prompt holds, or only those for `toolCallId` when given. */
export function toolResultCount(prompt: PromptMessage[], toolCallId?: string): number {
  return prompt
    .filter(message => message.role === 'tool' && Array.isArray(message.content))
    .flatMap(message => message.content as any[])
    .filter(part => part.type === 'tool-result' && (toolCallId === undefined || part.toolCallId === toolCallId)).length;
}

export async function collect(stream: { fullStream: AsyncIterable<any> }) {
  const chunks: any[] = [];
  for await (const chunk of stream.fullStream) chunks.push(chunk);
  return chunks;
}

/** The tool result the model received for `toolCallId` in a later prompt. */
export function toolResultSentToModel(call: ModelCall | undefined, toolCallId: string) {
  for (const message of call?.prompt ?? []) {
    if (message.role !== 'tool' || !Array.isArray(message.content)) continue;
    const part = message.content.find((p: any) => p.type === 'tool-result' && p.toolCallId === toolCallId);
    if (part) return part.output;
  }
  return undefined;
}
