/**
 * What a thread follower shows of a produced stream (COR-1690).
 *
 * A produced stream reaches followers as each step of the run published it, with no reader in between: a step the
 * engine runs again, a model retry, and a part that lands after the run ended all reach the thread as they were
 * published. The follower applies the reader's rules itself. `client-js` runs a client-side tool for every
 * `tool-call` part it reads from a followed thread, so a call shown twice runs that tool twice.
 *
 * The parts are written with the thread runtime's producer API, as a worker in another process writes them.
 */
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { Agent } from '../agent';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';

const RESOURCE = 'follower-user';

/** A follower of a fresh thread and a producer writing one produced stream of one run to it. */
async function produce() {
  const pubsub = new EventEmitterPubSub();
  const agent = new Agent({ id: 'agent', name: 'agent', instructions: 'Answer.', model: new MockLanguageModelV2() });
  const mastra = new Mastra({ agents: { agent }, pubsub, logger: false });
  onTestFinished(() => mastra.shutdown());
  const threadId = `thread-${crypto.randomUUID()}`;
  const runId = `run-${crypto.randomUUID()}`;
  const streamId = `stream-${crypto.randomUUID()}`;
  const thread = { threadId, resourceId: RESOURCE };
  const subscription = await mastra
    .getAgent('agent')
    .subscribeToThread({ resourceId: RESOURCE, threadId, withRunStatus: true });
  const parts: any[] = [];
  void (async () => {
    for await (const part of subscription.stream) parts.push(part);
  })();
  onTestFinished(() => subscription.unsubscribe());
  const writeTo = (run: { runId: string; streamId: string }, part: Record<string, unknown>) =>
    agentThreadStreamRuntime.publishProducedPart(pubsub, thread, {
      ...run,
      part: { runId: run.runId, from: 'AGENT', ...part },
      sourceId: 'exec:worker',
      generation: 1,
    });
  const endOf = (run: { runId: string; streamId: string }, status = 'success') =>
    agentThreadStreamRuntime.publishProducedEnd(pubsub, thread, { ...run, status });
  const write = (part: Record<string, unknown>) => writeTo({ runId, streamId }, part);
  const end = (status = 'success') => endOf({ runId, streamId }, status);
  /** Wait until the follower shows the run's outcome, so everything it shows of the stream is in. */
  const ended = () =>
    vi.waitFor(() => expect(parts.some(part => part.type === 'thread-run-status')).toBe(true), { timeout: 5_000 });
  return {
    writeTo,
    endOf,
    write,
    end,
    ended,
    parts,
    toolCalls: () => parts.filter(part => part.type === 'tool-call').map(part => part.payload.toolCallId),
    types: () => parts.map(part => part.type),
  };
}

const call = (toolCallId: string) => ({ type: 'tool-call', payload: { toolCallId, toolName: 'clientTool', args: {} } });
const stepStart = { type: 'step-start', payload: { messageId: 'message-1', request: {}, warnings: [] } };
const stepFinish = (reason: string) => ({
  type: 'step-finish',
  payload: { stepResult: { reason }, output: { usage: { totalTokens: 1 } }, metadata: {} },
});

describe('a follower of a produced stream', () => {
  // A step the engine runs again publishes its tool calls again. The reader shows them once.
  it('shows a call that a step published twice once', async () => {
    const p = await produce();
    await p.write(stepStart);
    await p.write(call('call-1'));
    await p.write(call('call-1'));
    await p.write(stepFinish('tool-calls'));
    await p.end();
    await p.ended();
    expect(p.toolCalls()).toEqual(['call-1']);
  });

  // A model retry starts a new attempt with a new step-start before the failed one finished; its call replaces the
  // failed attempt's call under the same id, and the reader shows the retried call too.
  it("shows a retried attempt's call after the failed attempt's call", async () => {
    const p = await produce();
    await p.write(stepStart);
    await p.write(call('call-1'));
    await p.write(stepStart);
    await p.write(call('call-1'));
    await p.write(stepFinish('tool-calls'));
    await p.end();
    await p.ended();
    expect(p.toolCalls()).toEqual(['call-1', 'call-1']);
  });

  // A call whose input streams again in the same attempt comes from a retry whose failure never reached the stream.
  it('shows a call whose input streamed again as a new call, and a plain repeat after it once', async () => {
    const p = await produce();
    await p.write(stepStart);
    await p.write({
      type: 'tool-call-input-streaming-start',
      payload: { toolCallId: 'call-1', toolName: 'clientTool' },
    });
    await p.write(call('call-1'));
    await p.write({
      type: 'tool-call-input-streaming-start',
      payload: { toolCallId: 'call-1', toolName: 'clientTool' },
    });
    await p.write(call('call-1'));
    await p.write(call('call-1'));
    await p.write(stepFinish('tool-calls'));
    await p.end();
    await p.ended();
    expect(p.toolCalls()).toEqual(['call-1', 'call-1']);
  });

  // A later step can reuse an id for a new call, and a retried step's calls stay replaceable.
  it('shows a call a later step makes under a reused id, and keeps a failed step open for its retry', async () => {
    const p = await produce();
    await p.write(stepStart);
    await p.write(call('call-1'));
    await p.write(stepFinish('tool-calls'));
    await p.write(stepStart);
    await p.write(call('call-1'));
    await p.write(stepFinish('retry'));
    await p.write(call('call-1'));
    await p.end();
    await p.ended();
    expect(p.toolCalls()).toEqual(['call-1', 'call-1']);
  });

  // A reader shows nothing of a stream after its tripwire chunk.
  it('shows nothing of the stream after its tripwire part', async () => {
    const p = await produce();
    await p.write(stepStart);
    await p.write({ type: 'text-delta', payload: { id: 'text', text: 'blocked text' } });
    await p.write({ type: 'tripwire', payload: { reason: 'blocked' } });
    await p.write(stepFinish('tripwire'));
    await p.write({ type: 'finish', payload: { stepResult: { reason: 'tripwire' }, output: {} } });
    await p.end('tripwire');
    await p.ended();
    const types = p.types().filter(type => type !== 'thread-run-status');
    expect(types.slice(types.indexOf('tripwire') + 1)).toEqual([]);
  });

  // A part that lands after the run's end, such as a background task's result published late, must not open the
  // run again for the follower.
  it('drops a part that arrives after the stream ended', async () => {
    const p = await produce();
    await p.write(stepStart);
    await p.write({ type: 'text-delta', payload: { id: 'text', text: 'answer' } });
    await p.write({ type: 'finish', payload: { stepResult: { reason: 'stop' }, output: {} } });
    await p.end();
    await p.ended();
    await p.write({ type: 'tool-result', payload: { toolCallId: 'late', toolName: 'background', result: 1 } });
    await p.end();
    // The follower handles the thread's events in order, so once it shows a later run's end it handled these.
    const next = { runId: `run-${crypto.randomUUID()}`, streamId: `stream-${crypto.randomUUID()}` };
    await p.writeTo(next, { type: 'text-delta', payload: { id: 'text', text: 'next run' } });
    await p.endOf(next);
    await vi.waitFor(() => expect(p.parts.filter(part => part.type === 'thread-run-status')).toHaveLength(2), {
      timeout: 5_000,
    });
    expect(p.parts.filter(part => part.payload?.toolCallId === 'late')).toEqual([]);
    expect(p.parts.filter(part => part.type === 'thread-run-status').map(part => part.payload.status)).toEqual([
      'success',
      'success',
    ]);
  });
});
