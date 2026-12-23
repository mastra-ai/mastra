import { ReadableStream } from 'node:stream/web';
import { describe, expect, it } from 'vitest';
import { MessageList } from '../../agent/message-list';
import { ChunkFrom } from '../types';
import type { ChunkType } from '../types';
import { MastraModelOutput } from './output';

/**
 * Parallel tool results can stream in completion order (#21902). The run's `toolResults` and
 * the step's results must still come back in the order the model called the tools, including
 * after the stream's state was saved and restored from JSON, as on a storage-backed resume.
 */
const runId = 'tool-result-order';
const model = { modelId: 'test-model', provider: 'test', version: 'v3' as const };

const toolCall = (toolCallId: string): ChunkType =>
  ({
    type: 'tool-call',
    runId,
    from: ChunkFrom.AGENT,
    payload: { toolCallId, toolName: 'lookup', args: { id: toolCallId } },
  }) as ChunkType;

const toolResult = (toolCallId: string): ChunkType =>
  ({
    type: 'tool-result',
    runId,
    from: ChunkFrom.AGENT,
    payload: { toolCallId, toolName: 'lookup', result: { id: toolCallId } },
  }) as ChunkType;

const stepFinish = (): ChunkType =>
  ({
    type: 'step-finish',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      id: 'step-1',
      output: { steps: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      stepResult: { reason: 'tool-calls', warnings: [], isContinued: false },
      metadata: {},
      messages: { nonUser: [], all: [] },
    },
  }) as ChunkType;

const finish = (): ChunkType =>
  ({
    type: 'finish',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      id: 'finish-1',
      output: { steps: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      stepResult: { reason: 'stop', warnings: [], isContinued: false },
      metadata: {},
      messages: { nonUser: [], all: [] },
    },
  }) as ChunkType;

const ids = (results: Array<{ payload: { toolCallId: string } }>) => results.map(r => r.payload.toolCallId);

describe('MastraModelOutput tool result order', () => {
  it('keeps call order for a restored step whose results arrived out of order', async () => {
    let feed!: ReadableStreamDefaultController<ChunkType>;
    const first = new MastraModelOutput({
      model,
      stream: new ReadableStream<ChunkType>({
        start(controller) {
          feed = controller as unknown as ReadableStreamDefaultController<ChunkType>;
        },
      }),
      messageList: new MessageList({ threadId: 'order-thread' }),
      messageId: 'msg-1',
      options: { runId },
    });

    const reader = first.fullStream.getReader();
    for (const chunk of [toolCall('call_a'), toolCall('call_b'), toolCall('call_c')]) feed.enqueue(chunk);
    // The calls finish in reverse order.
    for (const chunk of [toolResult('call_c'), toolResult('call_b'), toolResult('call_a')]) feed.enqueue(chunk);
    for (let read = 0; read < 6; read++) await reader.read();

    const saved = JSON.parse(JSON.stringify(first.serializeState()));
    reader.releaseLock();

    const restored = new MastraModelOutput({
      model,
      stream: new ReadableStream<ChunkType>({
        start(controller) {
          controller.enqueue(stepFinish());
          controller.enqueue(finish());
          controller.close();
        },
      }),
      messageList: new MessageList({ threadId: 'order-thread' }),
      messageId: 'msg-1',
      options: { runId },
      initialState: saved,
    });
    await restored.consumeStream();

    expect(ids(await restored.toolResults)).toEqual(['call_a', 'call_b', 'call_c']);
    const steps = await restored.steps;
    expect(ids(steps.at(-1)!.toolResults)).toEqual(['call_a', 'call_b', 'call_c']);
  });

  it('keeps call order when a sibling call suspends before the step finishes', async () => {
    const output = new MastraModelOutput({
      model,
      stream: new ReadableStream<ChunkType>({
        start(controller) {
          for (const id of ['call_a', 'call_b', 'call_c', 'call_d']) controller.enqueue(toolCall(id));
          // c finishes before a, then d suspends: the step never reaches step-finish.
          controller.enqueue(toolResult('call_c'));
          controller.enqueue(toolResult('call_a'));
          controller.enqueue({
            type: 'tool-call-suspended',
            runId,
            from: ChunkFrom.AGENT,
            payload: { toolCallId: 'call_d', toolName: 'lookup', suspendPayload: { confirm: true } },
          } as ChunkType);
          controller.close();
        },
      }),
      messageList: new MessageList({ threadId: 'order-thread' }),
      messageId: 'msg-1',
      options: { runId },
    });
    await output.consumeStream();

    expect(ids(await output.toolResults)).toEqual(['call_a', 'call_c']);
  });
});
