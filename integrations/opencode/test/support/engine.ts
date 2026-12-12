// A real `ObservationalMemory` over in-memory storage with scripted models. Outside `src/` so it is
// never built or published.
import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryDB, InMemoryMemory } from '@mastra/core/storage';
import { ObservationalMemory } from '@mastra/memory/processors';
import type { ObservationalMemoryModel } from '../../src/server/contracts.js';

const usage = { inputTokens: 100, outputTokens: 50, totalTokens: 150 };

export function scriptedModel(text: string, error?: Error): ObservationalMemoryModel {
  const answer = () => {
    if (error !== undefined) throw error;
    return text;
  };
  // The engine accepts AI SDK v2 models; this is the smallest object it calls.
  return {
    specificationVersion: 'v2',
    provider: 'scripted',
    modelId: 'scripted',
    supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'text', text: answer() }],
      finishReason: 'stop',
      usage,
      warnings: [],
    }),
    doStream: async () => {
      const value = answer();
      const parts = [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: value },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: 'stop', usage },
      ];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
  } as unknown as ObservationalMemoryModel;
}

export function observerOutput(lines: number): string {
  // Distinct lines, because the engine rejects repetitive Observer output as degenerate.
  const facts = Array.from(
    { length: lines },
    (_, i) => `* User asked about src/module${i}.ts, line ${i * 13}, which handles case ${i * 37}`,
  );
  return [
    '<observations>',
    ...facts,
    '</observations>',
    '<current-task>',
    '- Primary: fix the failing build',
    '</current-task>',
    '<suggested-response>',
    'Run the build again',
    '</suggested-response>',
  ].join('\n');
}

// Small thresholds, so a few messages trigger the engine.
export function testEngine(options: { observer?: ObservationalMemoryModel; observationTokens?: number }): {
  om: ObservationalMemory;
  storage: InMemoryMemory;
} {
  const storage = new InMemoryMemory({ db: new InMemoryDB() });
  const om = new ObservationalMemory({
    storage,
    scope: 'thread',
    observation: {
      model: options.observer ?? scriptedModel(observerOutput(10)),
      messageTokens: 500,
      bufferTokens: 0.2,
      failurePolicy: 'continue',
    },
    reflection: {
      model: scriptedModel('<observations>\n* User is fixing the build\n</observations>'),
      observationTokens: options.observationTokens ?? 50_000,
      failurePolicy: 'continue',
    },
  });
  return { om, storage };
}

/** About 50 tokens each, alternating user and assistant. */
export async function addMessages(
  storage: InMemoryMemory,
  threadId: string,
  count: number,
  prefix: string,
  start = Date.now() - 60_000,
): Promise<MastraDBMessage[]> {
  const messages = Array.from({ length: count }, (_, i): MastraDBMessage => ({
    id: `${prefix}-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    threadId,
    createdAt: new Date(start + i * 1000),
    content: { format: 2, parts: [{ type: 'text', text: `${prefix} message ${i}: `.padEnd(200, 'x') }] },
  }));
  await storage.saveMessages({ messages });
  return messages;
}
