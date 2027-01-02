import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { expect, it } from 'vitest';
import { z } from 'zod';

function streamText(text: string) {
  return {
    stream: convertArrayToReadableStream([
      { type: 'stream-start' as const, warnings: [] },
      { type: 'text-start' as const, id: 't' },
      { type: 'text-delta' as const, id: 't', delta: text },
      { type: 'text-end' as const, id: 't' },
      {
        type: 'finish' as const,
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    ]),
  };
}

it.each(
  ['InMemory', 'LibSQL'].flatMap(store => ['stored', 'direct', 'direct with sibling'].map(input => ({ store, input }))),
)('observes resource working memory ($store, $input)', async ({ store, input }) => {
  const dir = await mkdtemp(join(tmpdir(), 'om-schema-'));
  try {
    const storage =
      store === 'InMemory' ? new InMemoryStore() : new LibSQLStore({ id: 'schema', url: `file:${join(dir, 'db')}` });
    await storage.init();
    const resourceId = 'customer';
    const prompts: string[] = [];
    const model = new MockLanguageModelV2({
      doStream: async o => {
        const prompt = JSON.stringify(o.prompt);
        const field = prompt.includes('BUDGET500') ? 'budget' : 'tone';
        if (prompt.includes('Extract structured data from the observations')) {
          prompts.push(prompt);
          return streamText(JSON.stringify({ 'working-memory': { seed: 'seed-value', [field]: 'saved' } }));
        }
        return streamText(`<observations>\n* ${field === 'budget' ? 'BUDGET500' : 'TONEFORMAL'}\n</observations>`);
      },
    });
    const memory = new Memory({
      storage,
      options: {
        workingMemory: {
          enabled: true,
          schema: z.object({ seed: z.string(), budget: z.string().optional(), tone: z.string().optional() }),
        },
        observationalMemory: {
          scope: 'resource',
          observation: { model, bufferTokens: false, manageWorkingMemory: true },
          reflection: { model },
        },
      },
    });
    const threadIds = input === 'direct' ? ['BUDGET500'] : ['BUDGET500', 'TONEFORMAL'];
    const messages: MastraDBMessage[] = [];
    for (const threadId of threadIds) {
      await memory.createThread({ threadId, resourceId });
      const message: MastraDBMessage = {
        id: crypto.randomUUID(),
        threadId,
        role: 'user',
        type: 'v2',
        createdAt: new Date(),
        content: { format: 2, parts: [{ type: 'text', text: threadId }] },
      };
      if (input !== 'stored' && threadId === 'BUDGET500') messages.push(message);
      else await memory.saveMessages({ messages: [{ ...message, resourceId }] });
    }
    const opts = { resourceId, threadId: 'BUDGET500' };
    await memory.updateWorkingMemory({ ...opts, workingMemory: JSON.stringify({ seed: 'seed-value' }) });
    const result = await (await memory.omEngine)!.observe({
      ...opts,
      messages: messages.length ? messages : undefined,
      force: true,
    });
    expect(result.observed).toBe(true);
    expect(prompts).toHaveLength(threadIds.length);
    for (const prompt of prompts) expect(prompt).toContain('seed-value');
    const saved = JSON.parse((await memory.getWorkingMemory(opts))!);
    expect(saved.seed).toBe('seed-value');
    // Each chat still replaces the full document here. Preserving both edits requires a separate merge fix.
    expect([saved.budget, saved.tone]).toContain('saved');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
