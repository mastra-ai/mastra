import { expect, it } from 'vitest';
import { MockMemory } from '../../../../memory/mock';
import type { MastraIdGenerator } from '../../../../types';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * A Mastra `idGenerator` names the user message a run saves to memory on every engine,
 * so an app that keys its own records by message id can find the message it sent.
 */
describeForAllEngines('AIMock loop scenario: message IDs from the idGenerator', engine => {
  const getMock = useLoopScenarioAimock();

  // The Inngest host Mastra is shared by every scenario in the run.
  it.skipIf(engine === 'inngest').each(['generate', 'stream'] as const)(
    '%s() saves the user message under an idGenerator id',
    async method => {
      const llm = getMock();
      llm.on({ endpoint: 'chat' }, { content: 'Noted.' });
      const memory = new MockMemory();
      const { agent, mastra } = await createSharedAgent(llm, { engine, memory });
      let messageIds = 0;
      mastra.setIdGenerator(((context?: Parameters<MastraIdGenerator>[0]) =>
        context?.idType === 'message'
          ? `app-msg-${++messageIds}`
          : globalThis.crypto.randomUUID()) as MastraIdGenerator);
      const threadId = `id-thread-${method}`;
      const options = { memory: { thread: threadId, resource: 'user-1' } };

      if (method === 'generate') {
        await agent.generate('Hello', options);
      } else {
        const result = await agent.stream('Hello', options);
        const output = 'output' in result ? (result.output as typeof result) : result;
        await output.consumeStream();
      }

      const { messages } = await memory.recall({ threadId, resourceId: 'user-1' });
      expect(messages.find(message => message.role === 'user')?.id).toMatch(/^app-msg-\d+$/);
    },
  );
});
