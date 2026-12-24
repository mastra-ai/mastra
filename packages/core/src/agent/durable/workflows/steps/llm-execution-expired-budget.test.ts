import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitterPubSub } from '../../../../events/event-emitter';
import { MastraTimeoutError } from '../../../../loop/timeout';
import { RequestContext } from '../../../../request-context';
import { PUBSUB_SYMBOL } from '../../../../workflows/constants';
import { MessageList } from '../../../message-list';
import { AGENT_STREAM_TOPIC } from '../../constants';
import { globalRunRegistry } from '../../run-registry';
import { createDurableLLMExecutionStep } from './llm-execution';

const runId = 'run-expired-budget';

describe('durable model step started after the total budget expired', () => {
  afterEach(() => {
    globalRunRegistry.delete(runId);
  });

  it('runs output processors on the timeout error it publishes', async () => {
    const pubsub = new EventEmitterPubSub();
    const published: any[] = [];
    await pubsub.subscribe(AGENT_STREAM_TOPIC(runId), event => {
      published.push(event);
    });
    const seen: string[] = [];
    const controller = new AbortController();
    controller.abort(new MastraTimeoutError({ timeoutType: 'total', timeoutMs: 100 }));
    globalRunRegistry.set(runId, {
      tools: {},
      model: { provider: 'mock', modelId: 'mock', specificationVersion: 'v2' },
      abortController: controller,
      abortSignal: controller.signal,
      processorStates: new Map(),
      outputProcessors: [
        {
          id: 'watcher',
          processOutputStream: async ({ part }: any) => {
            seen.push(part.type);
            return part;
          },
        },
      ],
    } as any);

    const messageList = new MessageList({ threadId: 'thread-1' });
    messageList.add('hello', 'input');
    const output: any = await createDurableLLMExecutionStep().execute({
      runId,
      workflowId: 'wf',
      inputData: {
        runId,
        agentId: 'agent-1',
        messageId: 'message-1',
        messageListState: messageList.serialize(),
        toolsMetadata: [],
        modelConfig: { provider: 'mock', modelId: 'mock' },
        options: {},
        state: {},
      },
      requestContext: new RequestContext(),
      state: {},
      setState: async () => {},
      getState: () => ({}),
      getInitData: () => ({ runId, agentId: 'agent-1', options: {} }),
      getStepResult: () => undefined,
      tracingContext: {},
      [PUBSUB_SYMBOL]: pubsub,
    } as any);

    expect(output.stepResult.reason).toBe('error');
    expect(published.some(event => event.data?.type === 'error')).toBe(true);
    expect(seen).toContain('error');
    await pubsub.close();
  });
});
