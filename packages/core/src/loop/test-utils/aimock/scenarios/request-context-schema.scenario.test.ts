import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import { MockMemory } from '../../../../memory/mock';
import { RequestContext } from '../../../../request-context';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * An agent's `defaultOptions` function may rely on `requestContextSchema`: the schema
 * says `userId` is there, so the function reads it. A call whose request context the
 * schema refuses must fail with the validation error on every engine, before
 * `defaultOptions` runs, the provider is called or anything is saved to the thread.
 */
describeForAllEngines('AIMock loop scenario: request context schema', engine => {
  const getMock = useLoopScenarioAimock();

  it.each(['generate', 'stream'] as const)(
    '%s() rejects a request context the schema refuses before defaultOptions read it',
    async method => {
      const llm = getMock();
      llm.on({ endpoint: 'chat' }, { content: 'This model should never be called.' });
      const memory = new MockMemory();
      const { agent } = await createSharedAgent(llm, {
        engine,
        memory,
        requestContextSchema: z.object({ userId: z.string() }),
        defaultOptions: ({ requestContext }) => ({
          instructions: `Help ${(requestContext.get('userId') as string).toUpperCase()}`,
        }),
      });
      const threadId = `request-context-schema-${engine}-${method}`;
      const requestContext = new RequestContext();
      requestContext.set('apiKey', 'key-123');

      await expect(
        agent[method]('Hello', { requestContext, memory: { thread: threadId, resource: 'user-1' } }),
      ).rejects.toMatchObject({ id: 'AGENT_REQUEST_CONTEXT_VALIDATION_FAILED' });

      expect(llm.getRequests()).toHaveLength(0);
      const { messages } = await memory.recall({ threadId, resourceId: 'user-1' });
      expect(messages).toEqual([]);
    },
  );
});
