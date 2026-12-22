import { expect, it } from 'vitest';
import { MockMemory } from '../../../../memory/mock';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * Memory stores and recalls a conversation by thread and resource. A call that names a thread but no
 * resource must fail on every engine before the provider is called, instead of running without the
 * conversation and then saving the turn to a thread whose resource was guessed from its id.
 */
describeForAllEngines('AIMock loop scenario: memory needs a thread and a resource', engine => {
  const getMock = useLoopScenarioAimock();

  it.each(['generate', 'stream'] as const)('%s() rejects a thread without a resource', async method => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'This model should never be called.' });
    const memory = new MockMemory();
    const { agent } = await createSharedAgent(llm, { engine, memory });
    const threadId = `thread-without-resource-${method}`;

    await expect(agent[method]('Hello', { memory: { thread: threadId } })).rejects.toThrow(
      'A resourceId and a threadId must be provided when using Memory',
    );

    expect(llm.getRequests()).toHaveLength(0);
    expect(await memory.getThreadById({ threadId })).toBeNull();
  });
});
