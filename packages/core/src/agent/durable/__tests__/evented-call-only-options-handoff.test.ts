/**
 * COR-1727: functions passed to `stream()` exist only in the process that started the run. When an
 * evented run's later steps run on another process, that process says which of the call's options
 * do not apply there, and never substitutes the Agent's own value for one the call replaced: a call
 * that passed its own error processors gets none of the Agent's on another process.
 *
 * Two Mastra instances share one storage and one pubsub. A starts the run and reads its stream; to
 * hand the rest of the run to B, A stops its workers while its first model step is still running.
 */
import { APICallError } from '@ai-sdk/provider-v5';
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { noopLogger } from '../../../logger/noop-logger';
import { Mastra } from '../../../mastra';
import type { ErrorProcessor } from '../../../processors';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

/** First step calls `note`, held open until `hold` resolves; the second step fails with a 400. */
function model(gate: { entered: () => void; hold?: Promise<void> }) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      call++;
      if (call > 1) {
        throw new APICallError({
          message: 'Invalid request',
          url: 'https://provider.test/v1/chat',
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
        });
      }
      gate.entered();
      await gate.hold;
      const parts: LanguageModelV2StreamPart[] = [
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: 'r-1', modelId: 'mock', timestamp: new Date(0) },
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'note', input: JSON.stringify({ text: 'hi' }) },
        { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ];
      return { stream: convertArrayToReadableStream(parts), rawCall: { rawPrompt: null, rawSettings: {} } };
    },
  }) as unknown as LanguageModelV2;
}

const recorder = (id: string, ran: string[], host: string): ErrorProcessor => ({
  id,
  processAPIError: async () => {
    ran.push(`${id}@${host}`);
    return { retry: false };
  },
});

describe('evented run whose later steps run on a process that did not start it', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    vi.restoreAllMocks();
  });

  async function run({ handOff, policy }: { handOff: boolean; policy?: 'off' }) {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const ran: string[] = [];
    let release!: () => void;
    let entered!: () => void;
    const modelStarted = new Promise<void>(resolve => (entered = resolve));
    const llm = model({ entered, hold: handOff ? new Promise<void>(resolve => (release = resolve)) : undefined });
    const instance = (host: string) => {
      const agent = new Agent({
        id: 'call-options-agent',
        name: 'Call options agent',
        instructions: 'Take a note.',
        model: llm,
        tools: {
          note: createTool({
            id: 'note',
            description: 'Take a note',
            inputSchema: z.object({ text: z.string() }),
            execute: async ({ text }) => ({ noted: text }),
          }),
        },
        errorProcessors: [recorder('agent-errors', ran, host)],
        durable: { executionEngine: 'evented', callScopedOptions: policy },
      });
      const mastra = new Mastra({ agents: { 'call-options-agent': agent }, storage, pubsub, logger: false });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const warn = vi.spyOn(noopLogger, 'warn');
    const a = instance('A');
    await a.startWorkers();
    if (handOff) await instance('B').startWorkers();

    const onFinish = vi.fn();
    const output = await a.getAgent('call-options-agent').stream('Take a note.', {
      onFinish,
      errorProcessors: [recorder('call-errors', ran, 'A')],
    });
    const chunks: any[] = [];
    const read = (async () => {
      for await (const chunk of output.fullStream) chunks.push(chunk);
    })();
    if (handOff) {
      await modelStarted;
      // A stops consuming workflow events before its model step publishes the tool step.
      const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
      const stopped = a.stopWorkers({ drainTimeout: 10_000 });
      await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
      release();
      await stopped;
    }
    await read;
    const handOffWarnings = warn.mock.calls
      .map(([message]) => String(message))
      .filter(message => message.includes('continues in a process that did not start it'));
    return { chunks, ran, handOffWarnings };
  }

  it("runs the call's error processors, not the Agent's, when one process runs every step", async () => {
    const { chunks, ran, handOffWarnings } = await run({ handOff: false });

    expect(chunks.find(chunk => chunk.type === 'tool-result')?.payload.result).toEqual({ noted: 'hi' });
    expect(ran).toEqual(['call-errors@A']);
    expect(handOffWarnings).toEqual([]);
  });

  it("runs neither the call's nor the Agent's error processors on the other process, and says why", async () => {
    const { chunks, ran, handOffWarnings } = await run({ handOff: true });

    expect(chunks.find(chunk => chunk.type === 'tool-result')?.payload.result).toEqual({ noted: 'hi' });
    expect(chunks.some(chunk => chunk.type === 'error')).toBe(true);
    expect(ran).toEqual([]);
    expect(handOffWarnings).toEqual([
      expect.stringMatching(
        /^\[DurableAgent:call-options-agent\] Run \S+ continues in a process that did not start it\. .*: onFinish, errorProcessors\.$/,
      ),
    ]);
  });

  it("says nothing on the other process when callScopedOptions is 'off'", async () => {
    const { ran, handOffWarnings } = await run({ handOff: true, policy: 'off' });

    expect(ran).toEqual([]);
    expect(handOffWarnings).toEqual([]);
  });
});
