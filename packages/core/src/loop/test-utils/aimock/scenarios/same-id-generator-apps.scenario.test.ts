import { expect, it } from 'vitest';
import { z } from 'zod';
import { MockMemory } from '../../../../memory/mock';
import { createTool } from '../../../../tools';
import type { MastraIdGenerator } from '../../../../types';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

/** Names every id by type with a counter, as an app that wants readable ids would. */
function countingIdGenerator(): MastraIdGenerator {
  const counters = new Map<string, number>();
  return ((context?: Parameters<MastraIdGenerator>[0]) => {
    const type = context?.idType ?? 'id';
    const next = (counters.get(type) ?? 0) + 1;
    counters.set(type, next);
    return `${type}-${next}`;
  }) as MastraIdGenerator;
}

/**
 * Two Mastra instances in one process (two apps, or one per tenant) can name runs and messages with
 * the same ids. Each run must keep reading its own conversation while the other one runs.
 */
describeForAllEngines('AIMock loop scenario: two apps with the same idGenerator', engine => {
  const getMock = useLoopScenarioAimock();

  // The Inngest host Mastra is shared by every scenario in the run.
  it.skipIf(engine === 'inngest')('each run continues its own conversation', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat', hasToolResult: false }, { toolCalls: [{ name: 'lookup', arguments: '{}' }] });
    llm.on({ endpoint: 'chat', hasToolResult: true }, { content: 'Found it.' });

    const startApp = async (app: string) => {
      let started!: () => void;
      let release!: () => void;
      const toolStarted = new Promise<void>(resolve => (started = resolve));
      const toolReleased = new Promise<void>(resolve => (release = resolve));
      const lookup = createTool({
        id: 'lookup',
        description: 'Look something up',
        inputSchema: z.object({}),
        execute: async () => {
          started();
          await toolReleased;
          return { found: true };
        },
      });
      const memory = new MockMemory();
      await memory.saveThread({
        thread: {
          id: 'support',
          resourceId: 'user-1',
          title: '',
          metadata: {},
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
      // Each app's database numbers its own messages, so both hold a `message-100`.
      await memory.saveMessages({
        messages: [
          {
            id: 'message-100',
            role: 'user',
            threadId: 'support',
            resourceId: 'user-1',
            createdAt: new Date(Date.now() - 1000),
            content: { format: 2, parts: [{ type: 'text', text: `${app} history` }] },
          },
        ],
      });
      const { agent, mastra } = await createSharedAgent(llm, { engine, memory, tools: { lookup } });
      mastra.setIdGenerator(countingIdGenerator());
      const result = await agent.stream(`${app} question`, { memory: { thread: 'support', resource: 'user-1' } });
      const output = 'output' in result ? (result.output as typeof result) : result;
      const finished = output.consumeStream();
      await toolStarted;
      return { release, finished };
    };

    const alpha = await startApp('Alpha');
    const beta = await startApp('Beta');
    alpha.release();
    await alpha.finished;
    beta.release();
    await beta.finished;

    const bodies = llm.getRequests().map(request => JSON.stringify(request.body));
    for (const app of ['Alpha', 'Beta']) {
      const other = app === 'Alpha' ? 'Beta' : 'Alpha';
      const own = bodies.filter(body => body.includes(`${app} question`));
      expect(own).toHaveLength(2);
      for (const body of own) {
        expect(body).toContain(`${app} history`);
        expect(body).not.toContain(`${other} history`);
        expect(body).not.toContain(`${other} question`);
      }
    }
  });
});
