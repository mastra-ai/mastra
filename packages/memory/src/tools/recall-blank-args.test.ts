import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';
import { Memory } from '../index';
import { recallTool } from './om-tools';

async function setup() {
  const memory = new Memory({ storage: new InMemoryStore() });
  const date = new Date('2026-01-01');
  await memory.saveThread({ thread: { id: 't', resourceId: 'r', createdAt: date, updatedAt: date } });
  const store = await memory.getMemoryStore();
  await store.saveMessages({
    messages: [
      {
        id: 'm',
        threadId: 't',
        resourceId: 'r',
        role: 'assistant',
        createdAt: date,
        content: {
          format: 2,
          parts: [
            { type: 'text', text: 'first part' },
            { type: 'text', text: 'second part' },
            ...['x', 'none'].map(toolName => ({
              type: 'tool-invocation' as const,
              toolInvocation: {
                state: 'result' as const,
                toolCallId: toolName,
                toolName,
                args: {},
                result: `result for ${toolName}`,
              },
            })),
          ],
        },
      },
    ],
  });
  const tool = recallTool(undefined, { retrievalScope: 'resource', searchEnabled: true });
  const context = { memory, agent: { threadId: 't', resourceId: 'r' } };
  return (args: Record<string, unknown>) => tool.execute!(args, context);
}

describe('recall absent optional arguments', () => {
  it.each([null, '', ' ', '\t\n'])('treats a blank cursor %j as absent', async cursor => {
    const recall = await setup();
    expect(await recall({ mode: 'messages', cursor })).toEqual(await recall({ mode: 'messages' }));
  });
  it('treats null optional values as absent', async () => {
    const recall = await setup();
    expect(
      await recall({
        mode: null,
        threadId: null,
        cursor: null,
        anchor: null,
        detail: null,
        partIndex: null,
        charOffset: null,
        toolName: null,
        before: null,
        after: null,
        limit: null,
        page: null,
      }),
    ).toEqual(await recall({}));
  });
  it.each([null, '', ' '])('ignores absent thread and filter fields %j', async value => {
    const recall = await setup();
    expect(
      await recall({ threadId: value, toolName: value, before: value, after: value, query: value, groupId: value }),
    ).toEqual(await recall({}));
  });
  it.each(['', ' '])('requires a query in search mode for %j', async query => {
    const recall = await setup();
    await expect(recall({ mode: 'search', query })).rejects.toThrow('query is required for mode="search"');
  });
  it.each(['', ' '])('requires a group ID in observations mode for %j', async groupId => {
    const recall = await setup();
    await expect(recall({ mode: 'observations', groupId })).rejects.toThrow(
      'groupId is required for mode="observations"',
    );
  });
  it('preserves an explicit first-part read and zero offset', async () => {
    const recall = await setup();
    const result = JSON.stringify(await recall({ cursor: 'm', partIndex: 0, charOffset: 0 }));
    expect(result).toContain('first part');
    expect(result).not.toContain('second part');
  });
  it.each(['x', 'none'])('preserves the real tool name %s', async toolName => {
    const recall = await setup();
    const result = JSON.stringify(await recall({ toolName, detail: 'high' }));
    expect(result).toContain(`result for ${toolName}`);
    expect(result).not.toContain('first part');
  });
});
