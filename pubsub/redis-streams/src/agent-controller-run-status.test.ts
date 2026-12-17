import { randomUUID } from 'node:crypto';
import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { InMemoryStore } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { REDIS_URL } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

describe('AgentController run status over Redis Streams', () => {
  let llm: LLMock;

  beforeAll(async () => {
    llm = new LLMock({ port: 0 });
    await llm.start();
    llm.on({ endpoint: 'chat' }, { content: 'The order is complete.' });
  });

  afterAll(async () => {
    await llm.stop();
  });

  it('recovers a completed Session run by run and signal identity after reconnecting', async () => {
    const storage = new InMemoryStore();
    const keyPrefix = `agent-controller-run-status-${randomUUID()}`;
    const openai = createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
    const createController = async (pubsub: RedisStreamsPubSub) => {
      const agent = new Agent({
        id: 'run-status-agent',
        name: 'Run status agent',
        instructions: 'Reply briefly.',
        model: openai.chat('gpt-4o-mini'),
      });
      const controller = new AgentController({
        id: 'run-status-controller',
        storage,
        pubsub,
        initialState: { yolo: true },
        modes: [{ id: 'default', name: 'Default', default: true, agent, defaultModelId: 'openai/gpt-4o-mini' }],
      });
      await controller.init();
      return controller;
    };

    let pubsub = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix, blockMs: 50 });
    const controller = await createController(pubsub);
    const session = await controller.createSession({ id: 'session-1', ownerId: 'owner-1' });
    const thread = await session.thread.create({ id: 'thread-1' });
    const signalId = 'place-order';

    await session.sendMessage({ content: 'Place my order', signalId });

    const completedStatus = await session.getRunStatus({ signalId });
    expect(completedStatus).toEqual({ runId: expect.any(String), status: 'success' });
    const runId = completedStatus!.runId;

    session.thread.detachFromCurrent();
    await controller.destroy();
    await pubsub.close();

    pubsub = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix, blockMs: 50 });
    try {
      const restartedController = await createController(pubsub);
      const restartedSession = await restartedController.createSession({
        id: 'session-2',
        ownerId: 'owner-1',
        createInitialThread: false,
      });
      await restartedSession.thread.switch({ threadId: thread.id });

      await expect(restartedSession.getRunStatus({ runId })).resolves.toEqual({
        runId,
        status: 'success',
      });
      await expect(restartedSession.getRunStatus({ signalId })).resolves.toEqual({
        runId,
        status: 'success',
      });

      await restartedController.destroy();
    } finally {
      await pubsub.close();
    }
  });
});
