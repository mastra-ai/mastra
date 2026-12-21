import { randomUUID } from 'node:crypto';
import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { InMemoryStore } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

  it('recovers a completed Session run by caller-provided run ID after reconnecting', async () => {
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
    const runId = 'place-order';

    const live: string[] = [];
    session.subscribe(
      e => {
        if (e.type === 'run_status' && e.runId === runId) live.push(e.status);
      },
      { withRunStatus: true },
    );
    const result = session.sendMessage({ content: 'Place my order', runId }, { returnResult: true });
    await expect(result.accepted).resolves.toMatchObject({ runId });
    await result;
    await vi.waitFor(() => expect(live).toEqual(['running', 'success']));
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
      const replayed: string[] = [];
      restartedSession.subscribe(
        e => {
          if (e.type === 'run_status' && e.runId === runId) replayed.push(e.status);
        },
        { withRunStatus: true },
      );
      await restartedSession.thread.switch({ threadId: thread.id });
      await vi.waitFor(() => expect(replayed).toContain('success'));
      await restartedController.destroy();
    } finally {
      await pubsub.close();
    }
  });
});
