import { expect, it } from 'vitest';
import { MessageHistory } from '../../../../processors/memory';
import { RequestContext } from '../../../../request-context';
import { InMemoryStore } from '../../../../storage';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * An agent without memory can still be given memory processors such as MessageHistory. With no memory of its own
 * to name a thread, they take it from the `MastraMemory` the caller put on the request context.
 */
describeForAllEngines('AIMock loop scenario: memory processors on an agent without memory', engine => {
  const getMock = useLoopScenarioAimock();

  it('recalls the history of the thread the request context names', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'Order 4417 ships Monday.' });
    const storage = (await new InMemoryStore().getStore('memory'))!;
    const createdAt = new Date();
    await storage.saveThread({
      thread: { id: 'support-thread', resourceId: 'user-1', title: '', metadata: {}, createdAt, updatedAt: createdAt },
    });
    await storage.saveMessages({
      messages: [
        {
          id: 'earlier-question',
          role: 'user',
          threadId: 'support-thread',
          resourceId: 'user-1',
          createdAt,
          content: { format: 2, parts: [{ type: 'text', text: 'My order number is 4417.' }] },
        },
      ],
    });
    const { agent } = await createSharedAgent(llm, {
      engine,
      inputProcessors: [new MessageHistory({ storage })],
    });
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: 'support-thread' }, resourceId: 'user-1' });

    const result = await agent.stream('When does it ship?', { requestContext });
    const output = 'output' in result ? (result.output as typeof result) : result;
    await output.consumeStream();

    expect(JSON.stringify(llm.getRequests()[0]!.body)).toContain('My order number is 4417.');
  });
});
