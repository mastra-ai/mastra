import { expect, it } from 'vitest';
import { MockMemory } from '../../../../memory/mock';
import type { MastraDBMessage } from '../../../../memory/types';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * `filterIncompleteToolCalls: false` keeps a stored tool call that never got a result in the
 * prompt on every engine, so the model can see the call it left unfinished.
 */
describeForAllEngines('AIMock loop scenario: incomplete tool calls from memory', engine => {
  const getMock = useLoopScenarioAimock();

  async function seedUnfinishedToolCall(memory: MockMemory, threadId: string) {
    await memory.saveThread({
      thread: {
        id: threadId,
        resourceId: 'user-1',
        title: 'Lookup',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    const messages: MastraDBMessage[] = [
      {
        id: `${threadId}-user`,
        role: 'user',
        threadId,
        resourceId: 'user-1',
        createdAt: new Date(Date.now() - 2000),
        content: { format: 2, parts: [{ type: 'text', text: 'Look up order 42' }] },
      },
      {
        id: `${threadId}-assistant`,
        role: 'assistant',
        threadId,
        resourceId: 'user-1',
        createdAt: new Date(Date.now() - 1000),
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: { state: 'call', toolCallId: 'unfinished-lookup-42', toolName: 'lookup', args: {} },
            },
          ],
        },
      },
    ];
    await memory.saveMessages({ messages });
  }

  it.each([
    [false, true],
    [undefined, false],
  ] as const)('filterIncompleteToolCalls: %s keeps the unfinished call in the prompt: %s', async (filter, kept) => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'Still looking.' });
    const memory = new MockMemory();
    const threadId = `unfinished-call-${String(filter)}`;
    await seedUnfinishedToolCall(memory, threadId);
    const { agent } = await createSharedAgent(llm, { engine, memory });

    await agent.generate('Any news?', {
      memory: { thread: threadId, resource: 'user-1', options: { filterIncompleteToolCalls: filter } },
    });

    const prompt = JSON.stringify(llm.getRequests()[0]?.body);
    expect(prompt.includes('unfinished-lookup-42')).toBe(kept);
  });
});
