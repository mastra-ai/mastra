import { expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { MockMemory } from '../../../../memory/mock';
import { RequestContext } from '../../../../request-context';
import { createTool } from '../../../../tools';
import {
  createSharedAgent,
  createSharedAgentInAnotherProcess,
  describeForAllEngines,
  useLoopScenarioAimock,
} from '../aimock-scenario';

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

  /**
   * A resume keeps the values the run started with, so it sends only what it adds and the schema is not checked
   * again. A run resumed in another process must behave like one resumed where it started: no validation error,
   * `defaultOptions` read once, and the tool sees both the run's values and the resume's.
   */
  // The Inngest host Mastra is shared by every scenario, so it can't stand in for another process.
  it.each(
    engine === 'inngest' ? (['where it started'] as const) : (['where it started', 'in another process'] as const),
  )(
    'resumes %s when the resume sends only new request-context keys',
    async where => {
      const llm = getMock();
      llm.on(
        { endpoint: 'chat', hasToolResult: false },
        { toolCalls: [{ id: 'call_ctx', name: 'lookup_status', arguments: { query: 'alpha' } }] },
      );
      llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Done.' });
      const toolSaw: unknown[] = [];
      const defaultOptions = vi.fn(() => ({ maxSteps: 3 }));
      const options = {
        engine,
        memory: new MockMemory(),
        requestContextSchema: z.object({ tenant: z.string() }),
        defaultOptions,
        tools: {
          lookup_status: createTool({
            id: 'lookup_status',
            description: 'Look up a status.',
            inputSchema: z.object({ query: z.string() }),
            requireApproval: true,
            execute: async (_input, { requestContext }) => {
              toolSaw.push({ tenant: requestContext?.get('tenant'), token: requestContext?.get('token') });
              return { status: 'OK' };
            },
          }),
        },
      };
      const shared = await createSharedAgent(llm, options);
      const memory = { thread: `request-context-resume-${engine}-${where}`, resource: 'user-1' };
      const run = await shared.agent.stream('Look up alpha', {
        memory,
        requestContext: new RequestContext([['tenant', 'acme']]),
        closeOnSuspend: true,
      });
      for await (const _chunk of run.fullStream) {
        // Drain to the approval suspension.
      }
      defaultOptions.mockClear();

      const resumer =
        where === 'where it started' ? shared : await createSharedAgentInAnotherProcess(llm, shared, options);
      const resumed = await resumer.agent.resumeStream(
        { approved: true },
        { runId: run.runId, toolCallId: 'call_ctx', memory, requestContext: new RequestContext([['token', 't-1']]) },
      );
      for await (const _chunk of resumed.fullStream) {
        // Drain the resumed turn.
      }

      expect(toolSaw).toEqual([{ tenant: 'acme', token: 't-1' }]);
      // createInngestAgent resolves options in its own wrapper rather than through the Agent, once per layer.
      if (engine !== 'inngest') expect(defaultOptions).toHaveBeenCalledTimes(1);
    },
    20_000,
  );
});
