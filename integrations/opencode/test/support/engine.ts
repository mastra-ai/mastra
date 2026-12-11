/**
 * Test support: a real `ObservationalMemory` over in-memory storage, with scripted Observer and
 * Reflector models at the model boundary, so a test reads the parts, records and thread metadata
 * the engine itself produces. Lives outside `src/` so it is never built or published.
 *
 * A test builds an engine with {@link testEngine}, saves messages with {@link addMessages}, then
 * calls the engine (`om.observe`, `om.buffer`, `om.activate`, `om.emitProgress`) with the writer
 * under test. {@link scriptedModel} makes a model answer a fixed text or fail with a given error;
 * {@link observerOutput} builds Observer output the engine accepts.
 *
 * @example
 * const { om, storage } = testEngine({ observer: scriptedModel(observerOutput(10)) });
 * await addMessages(storage, 'ses_1', 10, 'msg');
 * await om.observe({ threadId: 'ses_1', writer, force: true });
 */
import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryDB, InMemoryMemory } from '@mastra/core/storage';
import { ObservationalMemory } from '@mastra/memory/processors';
import type { ObservationalMemoryModel } from '../../src/server/contracts.js';

const usage = { inputTokens: 100, outputTokens: 50, totalTokens: 150 };

/**
 * A language model that answers every call with `text`, or fails with `error` when given. Only
 * the model is scripted; the engine's prompt building, parsing and storage run for real.
 */
export function scriptedModel(text: string | (() => string), error?: Error): ObservationalMemoryModel {
  /** The scripted text, or the scripted error thrown as a provider would fail the call. */
  const answer = () => {
    if (error !== undefined) throw error;
    return typeof text === 'string' ? text : text();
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

/** Observer output with `lines` distinct facts, a current task and a suggested response. */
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

/** An engine over fresh in-memory storage with small thresholds, so a few messages trigger it. */
export function testEngine(options: {
  observer?: ObservationalMemoryModel;
  reflector?: ObservationalMemoryModel;
  messageTokens?: number;
  observationTokens?: number;
}): { om: ObservationalMemory; storage: InMemoryMemory } {
  const storage = new InMemoryMemory({ db: new InMemoryDB() });
  const om = new ObservationalMemory({
    storage,
    scope: 'thread',
    observation: {
      model: options.observer ?? scriptedModel(observerOutput(10)),
      messageTokens: options.messageTokens ?? 500,
      bufferTokens: 0.2,
      failurePolicy: 'continue',
    },
    reflection: {
      model: options.reflector ?? scriptedModel('<observations>\n* User is fixing the build\n</observations>'),
      observationTokens: options.observationTokens ?? 50_000,
      failurePolicy: 'continue',
    },
  });
  return { om, storage };
}

/** Saves `count` alternating user and assistant messages of about 50 tokens each. */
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
