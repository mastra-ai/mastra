import { expect, it } from 'vitest';
import type { MastraIdGenerator } from '../../../../types';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * A Mastra `idGenerator` names every run an agent starts without a caller run ID,
 * whichever engine runs it, so the run ID a call returns is the one the app chose.
 */
describeForAllEngines('AIMock loop scenario: run IDs from the idGenerator', engine => {
  const getMock = useLoopScenarioAimock();

  // The Inngest host Mastra is shared by every scenario in the run.
  it.skipIf(engine === 'inngest').each(['generate', 'stream'] as const)(
    '%s() names its run with the Mastra idGenerator',
    async method => {
      const llm = getMock();
      llm.on({ endpoint: 'chat' }, { content: 'Done.' });
      const { agent, mastra } = await createSharedAgent(llm, { engine });
      const runRequests: Parameters<MastraIdGenerator>[0][] = [];
      mastra.setIdGenerator(((context?: Parameters<MastraIdGenerator>[0]) => {
        if (context?.idType !== 'run') return globalThis.crypto.randomUUID();
        runRequests.push(context);
        return `app-run-${runRequests.length}`;
      }) as MastraIdGenerator);

      const runId =
        method === 'generate'
          ? (await agent.generate('Hello')).runId
          : await (async () => {
              const result = await agent.stream('Hello');
              const output = 'output' in result ? (result.output as typeof result) : result;
              await output.consumeStream();
              return result.runId;
            })();

      expect(runId).toBe('app-run-1');
      expect(runRequests[0]).toMatchObject({ idType: 'run', source: 'agent', entityId: agent.id });
    },
  );
});
