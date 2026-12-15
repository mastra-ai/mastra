import { expect, it } from 'vitest';
import { MockMemory } from '../../../../memory/mock';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * Metadata a call passes with its memory thread is merged into the stored thread on every engine, so an app
 * that tags a conversation on a later turn (a plan change, a ticket id) finds the tag on the thread.
 */
describeForAllEngines('AIMock loop scenario: thread metadata from the call', engine => {
  const getMock = useLoopScenarioAimock();

  it.each(['generate', 'stream'] as const)('%s() merges call metadata into a stored thread', async method => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'Noted.' });
    const memory = new MockMemory();
    const threadId = `support-thread-${method}`;
    await memory.saveThread({
      thread: {
        id: threadId,
        resourceId: 'user-1',
        title: 'Support',
        metadata: { plan: 'free', locale: 'en' },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    const { agent } = await createSharedAgent(llm, { engine, memory });
    const options = { memory: { thread: { id: threadId, metadata: { plan: 'pro' } }, resource: 'user-1' } };

    if (method === 'generate') {
      await agent.generate('I upgraded', options);
    } else {
      const result = await agent.stream('I upgraded', options);
      const output = 'output' in result ? (result.output as typeof result) : result;
      await output.consumeStream();
    }

    expect((await memory.getThreadById({ threadId }))?.metadata).toEqual({ plan: 'pro', locale: 'en' });
  });
});
