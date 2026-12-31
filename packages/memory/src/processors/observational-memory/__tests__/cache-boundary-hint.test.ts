import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';
import { Memory } from '../../../index';
import { markObservationCacheBoundary } from '../cache-boundary';
import * as processors from '../index';
import { ObservationalMemory } from '../index';

// Memory renders each observation chunk as its own closed block, newest last, and puts what changes more often
// (date hints, the current task) after them. It hints where the stable parts end with
// `providerOptions.mastra.cacheBoundary: true` and a `boundaryName`, so a model adapter can place a real cache mark
// there. Provider adapters never read `providerOptions.mastra`.

const chunk = (time: string, text: string) => `Date: Nov 20, 2026\n* 🔴 (${time}) ${text}`;
const boundary = (iso: string) => ObservationalMemory.createMessageBoundary(new Date(iso));
const twoChunks = chunk('09:00', 'User likes tea') + boundary('2026-11-20T09:05:00Z') + chunk('10:00', 'User moved');

type PromptMessage = { role: string; content: unknown; providerOptions?: Record<string, any> };
const named = (message: PromptMessage, boundaryName: string) =>
  message.providerOptions?.mastra?.cacheBoundary === true &&
  message.providerOptions.mastra.boundaryName === boundaryName;
const hinted = (message: PromptMessage) => named(message, 'after-observations');
const hintedBeforeMemory = (message: PromptMessage) => named(message, 'before-observations');
// What a reader from before `boundaryName` (Mastra Code 1.22) sees: `cacheBoundary: true` on any message.
const hintedForOlderReader = (message: PromptMessage) => message.providerOptions?.mastra?.cacheBoundary === true;
const isChunk = (message: PromptMessage) =>
  message.role === 'system' &&
  typeof message.content === 'string' &&
  message.content.startsWith('<observations>\n') &&
  message.content.endsWith('\n</observations>');

async function run(
  observations: string | undefined,
  readOnly: boolean,
  provider?: string,
  { instructions = 'Help the user.', fresh = false }: { instructions?: string; fresh?: boolean } = {},
) {
  const store = new InMemoryStore();
  const memory = new Memory({
    storage: store,
    options: {
      lastMessages: 0,
      observationalMemory: {
        scope: 'thread',
        observation: { model: 'openai/gpt-4o-mini', messageTokens: 100_000, bufferTokens: false },
        reflection: { observationTokens: 100_000 },
      },
    },
  });
  const threadId = 'cache-boundary-thread';
  const resourceId = 'cache-boundary-resource';
  if (!fresh)
    await memory.saveThread({
      thread: {
        id: threadId,
        resourceId,
        title: 'Cache boundary',
        createdAt: new Date(),
        updatedAt: new Date(),
        metadata: { mastra: { om: { currentTask: 'Pack the boxes' } } },
      },
    });
  const storage = await store.getStore('memory');
  if (!storage) throw new Error('Missing memory store');
  if (observations) {
    const record = await storage.initializeObservationalMemory({ threadId, resourceId, scope: 'thread', config: {} });
    await storage.updateActiveObservations({
      id: record.id,
      observations,
      tokenCount: 100,
      lastObservedAt: new Date(),
    });
  }
  const prompts: PromptMessage[][] = [];
  const agent = new Agent({
    id: 'cache-boundary-agent',
    name: 'Cache boundary agent',
    instructions,
    memory,
    model: new MockLanguageModelV2({
      ...(provider ? { provider } : {}),
      doGenerate: async ({ prompt }) => {
        prompts.push(prompt as PromptMessage[]);
        return {
          content: [{ type: 'text', text: 'Noted.' }],
          finishReason: 'stop',
          usage: { inputTokens: 100, outputTokens: 2, totalTokens: 102 },
          warnings: [],
        };
      },
    }),
  });
  await agent.generate('What next?', { memory: { thread: threadId, resource: resourceId, options: { readOnly } } });
  expect(prompts).toHaveLength(1);
  const stored = JSON.stringify({
    messages: await storage.listMessages({ threadId, perPage: false }),
    record: await storage.getObservationalMemory(threadId, resourceId),
    thread: await storage.getThreadById({ threadId }),
  });
  return { prompt: prompts[0]!, stored };
}

describe('observational memory cache boundary hint', () => {
  it.each([false, true])('reaches the model on the last observation chunk only (readOnly=%s)', async readOnly => {
    const { prompt } = await run(twoChunks, readOnly);
    const chunkIndexes = prompt.flatMap((message, index) => (isChunk(message) ? [index] : []));
    const hintedIndexes = prompt.flatMap((message, index) => (hinted(message) ? [index] : []));

    expect(chunkIndexes).toHaveLength(2);
    expect(hintedIndexes).toEqual([chunkIndexes.at(-1)]);
    // The current task follows the hinted chunk, so the hint marks where the stable part ends.
    const after = JSON.stringify(prompt.slice(chunkIndexes.at(-1)! + 1));
    expect(after).toContain('Pack the boxes');
    expect(JSON.stringify(prompt.slice(0, chunkIndexes.at(-1)! + 1))).not.toContain('Pack the boxes');
  });

  it.each([false, true])('is not stored with messages, the record or the thread (readOnly=%s)', async readOnly => {
    const { stored } = await run(twoChunks, readOnly);

    expect(stored.includes('cacheBoundary')).toBe(false);
  });

  it('adds no hint for a Chat Completions model', async () => {
    const { prompt } = await run(twoChunks, false, 'vllm.chat');

    expect(prompt.some(hinted)).toBe(false);
  });

  // An agent's own instruction can look like a chunk. Only chunks memory rendered get the hint.
  const lookalike = '<observations>\nAlways answer in French\n</observations>';

  it.each([false, true])(
    'leaves a lookalike instruction alone on a thread without observations (new thread=%s)',
    async fresh => {
      const { prompt } = await run(undefined, false, undefined, { instructions: lookalike, fresh });

      expect(prompt.some(message => message.content === lookalike)).toBe(true);
      expect(prompt.some(hinted)).toBe(false);
    },
  );

  it("hints memory's last chunk, not a lookalike instruction, on a thread with observations", async () => {
    const { prompt } = await run(twoChunks, false, undefined, { instructions: lookalike });
    const hintedMessages = prompt.filter(hinted);

    expect(hintedMessages).toHaveLength(1);
    expect(hintedMessages[0]!.content).not.toBe(lookalike);
    expect(String(hintedMessages[0]!.content)).toContain('User moved');
  });

  it('adds no hint when there are no observations', async () => {
    const { prompt } = await run(undefined, false);

    expect(prompt.some(hinted)).toBe(false);
  });

  it.each([false, true])(
    "hints the agent's instructions as the message before memory's context (readOnly=%s)",
    async readOnly => {
      const { prompt, stored } = await run(twoChunks, readOnly);
      const beforeMemory = prompt.filter(hintedBeforeMemory);

      expect(beforeMemory.map(message => message.content)).toEqual(['Help the user.']);
      // Memory's context starts right after it.
      const next = prompt[prompt.indexOf(beforeMemory[0]!) + 1]!;
      expect(next.role).toBe('system');
      expect(String(next.content)).not.toContain('Help the user.');
      expect(stored.includes('boundaryName')).toBe(false);
    },
  );

  it('shows a reader that knows only cacheBoundary: true just the last chunk after memory starts', async () => {
    const { prompt } = await run(twoChunks, false);
    const memoryStart = prompt.findIndex(hintedBeforeMemory) + 1;
    const chunkIndexes = prompt.flatMap((message, index) => (isChunk(message) ? [index] : []));

    expect(memoryStart).toBeGreaterThan(0);
    const olderReaderSees = prompt.flatMap((message, index) =>
      index >= memoryStart && hintedForOlderReader(message) ? [index] : [],
    );
    expect(olderReaderSees).toEqual([chunkIndexes.at(-1)]);
  });

  it('adds no before-observations hint for a Chat Completions model', async () => {
    const { prompt } = await run(twoChunks, false, 'vllm.chat');

    expect(prompt.some(hintedBeforeMemory)).toBe(false);
  });
});

describe('markObservationCacheBoundary', () => {
  it('stays internal to memory', () => {
    expect('markObservationCacheBoundary' in processors).toBe(false);
  });

  const system = (content: string) => ({ role: 'system' as const, content });
  const chunks = [system('<observations>\none\n</observations>'), system('<observations>\ntwo\n</observations>')];
  const prompt = [system('preamble'), ...chunks, system('<current-task>\nShip\n</current-task>')];
  // What memory rendered this step: the system messages it tagged in the message list.
  const rendered = prompt.map(message => message.content);

  it('hints only the last chunk and keeps every message text as it was', () => {
    const out = markObservationCacheBoundary(prompt, 'anthropic.messages', rendered)!;

    expect(out.map(message => message.content)).toEqual(prompt.map(message => message.content));
    expect(out.map(message => hinted(message as PromptMessage))).toEqual([false, false, true, false]);
    expect(prompt.some(message => hinted(message as PromptMessage))).toBe(false);
  });

  it('hints only a chunk memory rendered, never a lookalike from elsewhere', () => {
    expect(markObservationCacheBoundary(prompt, 'anthropic.messages', [])).toBeUndefined();
    expect(markObservationCacheBoundary(prompt, 'anthropic.messages', undefined)).toBeUndefined();
    const out = markObservationCacheBoundary(prompt, 'anthropic.messages', [chunks[0]!.content])!;
    expect(out.map(message => hinted(message as PromptMessage))).toEqual([false, true, false, false]);
  });

  it('hints nothing without a chunk', () => {
    expect(markObservationCacheBoundary([system('preamble')], 'anthropic.messages', ['preamble'])).toBeUndefined();
  });

  it("names the system message before memory's first message 'before-observations', and that one only", () => {
    const withInstructions = [system('Instructions'), system('Skills'), ...prompt];
    const out = markObservationCacheBoundary(withInstructions, 'anthropic.messages', rendered)!;

    expect(out.map(message => message.content)).toEqual(withInstructions.map(message => message.content));
    expect(out.map(message => message.providerOptions?.mastra)).toEqual([
      undefined,
      { cacheBoundary: true, boundaryName: 'before-observations' },
      undefined,
      undefined,
      { cacheBoundary: true, boundaryName: 'after-observations' },
      undefined,
    ]);
    expect(withInstructions.some(message => 'providerOptions' in message)).toBe(false);
  });

  it('adds no before-observations hint when memory is the first message', () => {
    const out = markObservationCacheBoundary(prompt, 'anthropic.messages', rendered)!;

    expect(out.some(message => hintedBeforeMemory(message as PromptMessage))).toBe(false);
  });

  // Core merges the leading system messages for Chat Completions endpoints and skips the merge when an earlier
  // one carries providerOptions. No hint there keeps those requests exactly as they were, with any core.
  it.each(['openai.chat', 'vllm.chat', undefined])('hints nothing for the %s endpoint', apiProviderId => {
    expect(markObservationCacheBoundary(prompt, apiProviderId, rendered)).toBeUndefined();
  });
});
