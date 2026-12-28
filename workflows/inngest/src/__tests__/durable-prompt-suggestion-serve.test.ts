/**
 * Prompt suggestions for Inngest agents in serve topology.
 *
 * The final step writes the suggestion before the function ends, since the process can stop right after. Each step
 * replays the function, so the model must still be asked only once, and `finish` must not wait for the answer.
 */
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Agent } from '@mastra/core/agent';
import { getThreadPromptSuggestion } from '@mastra/core/memory';
import { DefaultStorage } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { simulateReadableStream } from 'ai';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createInngestAgent } from '../durable-agent';
import {
  getSharedInngest,
  getSharedMastra,
  setupSharedTestInfrastructure,
  teardownSharedTestInfrastructure,
} from './durable-agent.test.utils';

vi.setConfig({ testTimeout: 150_000, hookTimeout: 90_000 });

const dbUrl = pathToFileURL(path.join(tmpdir(), `mastra-prompt-suggestion-serve-${Date.now()}.db`)).href;

const usage = { inputTokens: 5, outputTokens: 5, totalTokens: 10 };

function mockModel(modelId: string, text: string, onGenerate?: () => Promise<void>): any {
  return {
    specificationVersion: 'v2',
    provider: 'mock',
    modelId,
    supportedUrls: {},
    async doGenerate() {
      await onGenerate?.();
      return { content: [{ type: 'text', text }], finishReason: 'stop', usage, warnings: [] };
    },
    async doStream() {
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: `${modelId}-response`, modelId, timestamp: new Date(0) },
            { type: 'text-start', id: 'text-1' },
            { type: 'text-delta', id: 'text-1', delta: text },
            { type: 'text-end', id: 'text-1' },
            { type: 'finish', finishReason: 'stop', usage },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  };
}

describe('Inngest agent prompt suggestions (serve topology)', () => {
  beforeAll(async () => {
    await setupSharedTestInfrastructure();
  });

  afterAll(async () => {
    await teardownSharedTestInfrastructure();
  });

  it('writes one suggestion after finish, saves it on the thread and pushes it to subscribers', async () => {
    const suffix = Date.now();
    const threadId = `prompt-suggestion-serve-thread-${suffix}`;
    const resourceId = `prompt-suggestion-serve-resource-${suffix}`;
    const storage = new DefaultStorage({ id: `prompt-suggestion-serve-${suffix}`, url: dbUrl });

    let finished = () => {};
    const finish = new Promise<void>(resolve => (finished = resolve));
    // Answers only once the reader got `finish`, so a run that holds `finish` for it never ends.
    const suggestionCall = vi.fn(() => finish);
    const agent = new Agent({
      id: `prompt-suggestion-serve-agent-${suffix}`,
      name: 'Prompt Suggestion Serve Agent',
      instructions: 'Reply briefly.',
      model: mockModel('reply-model', 'Added the retry. Want tests for it too?'),
      memory: new Memory({ storage }),
      defaultOptions: {
        suggestNextPrompt: { model: mockModel('suggestion-model', 'yes, add the tests', suggestionCall) },
      },
    });
    const inngestAgent = createInngestAgent({ agent, inngest: getSharedInngest() });
    getSharedMastra().addAgent(inngestAgent);

    const subscription = await inngestAgent.subscribeToThread({ resourceId, threadId });
    const pushed: any[] = [];
    const reader = (async () => {
      for await (const chunk of subscription.stream as AsyncIterable<any>) {
        if (chunk.type === 'data-prompt-suggestion') pushed.push(chunk);
      }
    })();

    const result = await inngestAgent.stream([{ role: 'user', content: 'Add a retry to the upload client.' }], {
      memory: { thread: threadId, resource: resourceId },
    });
    try {
      for await (const chunk of result.output.fullStream) {
        if ((chunk as any)?.type === 'finish') finished();
      }
      await vi.waitFor(() => expect(pushed).toHaveLength(1), { timeout: 30_000 });
    } finally {
      result.cleanup();
      subscription.unsubscribe();
      await reader;
    }

    const store = (await storage.getStore('memory'))!;
    const { messages } = await store.listMessages({ threadId });
    const reply = messages.find(message => message.role === 'assistant')!;
    const suggestion = { text: 'yes, add the tests', afterMessageId: reply.id };
    expect(getThreadPromptSuggestion((await store.getThreadById({ threadId }))?.metadata)).toEqual(suggestion);
    expect(pushed[0]).toMatchObject({ runId: result.runId, data: { threadId, ...suggestion } });
    expect(suggestionCall).toHaveBeenCalledTimes(1);
  });
});
