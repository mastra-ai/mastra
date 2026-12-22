import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import type { MastraDBMessage } from '@mastra/core/agent';
import { MessageList } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/request-context';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * A durable run saves its message list between steps. When a background tool finishes elsewhere, its result is
 * in storage while the saved list still holds the "running" placeholder. Observational Memory reloads the stored
 * message before the next model call.
 */
const threadId = 'thread';
const resourceId = 'resource';

const toolMessage = (status: 'running' | 'completed'): MastraDBMessage => ({
  id: 'assistant',
  role: 'assistant',
  createdAt: new Date('2026-01-01T00:00:01.000Z'),
  threadId,
  resourceId,
  content: {
    format: 2,
    parts: [
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'result', toolCallId: 'call-1', toolName: 'research', args: {}, result: status },
        providerMetadata: { mastra: { backgroundTask: { taskId: 'task-1', status } } },
      },
    ],
  },
});

describe('a background result stored after the run saved its message list', () => {
  let dbDir: string;

  beforeEach(async () => {
    dbDir = await mkdtemp(join(tmpdir(), 'om-stored-background-result-'));
  });

  afterEach(async () => {
    await rm(dbDir, { recursive: true, force: true });
  });

  it.each(['is still unsaved', 'was already saved by the previous step'])(
    'reaches the next step when the placeholder %s',
    async placeholder => {
      const model = new MockLanguageModelV2();
      const storage = new LibSQLStore({ id: 'om-background', url: `file:${join(dbDir, 'test.db')}` });
      await storage.init();
      const memory = new Memory({
        storage,
        options: {
          observationalMemory: {
            enabled: true,
            observation: { model, messageTokens: 500_000 },
            reflection: { model, observationTokens: 500_000 },
          },
        },
      });
      const thread = await memory.createThread({ threadId, resourceId });
      await memory.saveMessages({ messages: [toolMessage('completed')] });

      const messageList = new MessageList({ threadId, resourceId });
      messageList.add({ role: 'user', content: 'research this' }, 'input');
      messageList.add(toolMessage('running'), 'response');
      if (placeholder.startsWith('was')) messageList.add(messageList.clear.response.db(), 'memory');
      const restored = new MessageList({ threadId, resourceId }).deserialize(messageList.serialize());

      const requestContext = new RequestContext();
      requestContext.set('MastraMemory', { thread, resourceId });
      const processor = (await memory.getInputProcessors([], requestContext)).find(
        candidate => candidate.id === 'observational-memory',
      ) as any;
      await processor.processInputStep({
        messageList: restored,
        messages: restored.get.all.db(),
        requestContext,
        stepNumber: 1,
        state: {},
        steps: [],
        systemMessages: [],
        model,
        retryCount: 0,
        abort: (reason?: string) => {
          throw new Error(reason);
        },
      });

      const results = restored.get.all
        .db()
        .flatMap(message => message.content.parts)
        .flatMap(part => (part.type === 'tool-invocation' ? [part.toolInvocation] : []));
      expect(results).toMatchObject([{ toolCallId: 'call-1', state: 'result', result: 'completed' }]);
    },
  );
});
