/**
 * Runs core's aimock `describeForAllEngines` scenarios on the Inngest engine.
 *
 * Every scenario agent is wrapped with `createInngestAgent` and added to the shared Mastra that
 * the Inngest dev server calls back into, so each run goes through a real Inngest function.
 *
 * Each test worker starts its own dev server + app server once (on its own ports) and reuses
 * them for every file it runs. Workers can't share one dev server: every worker serves the same
 * agentic workflow, so the dev server would hand a run to whichever worker it picked.
 */
import type { Agent } from '@mastra/core/agent';
import { setScenarioEngineHost } from '@mastra/core/loop/test-utils/aimock/aimock-scenario';
import { beforeAll } from 'vitest';

// Start at 5100+ so worker ports stay clear of the default test ports (4100/4101) and `mastra dev` (4111).
const PORTS_PER_WORKER = 10;
process.env.INNGEST_TEST_PORT_OFFSET ??= String(1000 + PORTS_PER_WORKER * Number(process.env.VITEST_POOL_ID ?? 1));

// Imported after the port offset is set: the test utils read it at load time.
const { createInngestAgent } = await import('../../durable-agent');
const { createInngestRuntimeAgent } = await import('../../durable-agent/create-inngest-runtime-agent');
// Spike: INNGEST_AGENT_RUNTIME=1 runs the scenarios on an Inngest agent that goes through Core's durable runtime.
const wrap = process.env.INNGEST_AGENT_RUNTIME === '1' ? createInngestRuntimeAgent : createInngestAgent;
const testUtils = await import('../durable-agent.test.utils');
const { getSharedInngest, getSharedMastra, setupSharedTestInfrastructure, teardownSharedTestInfrastructure } =
  testUtils;

setScenarioEngineHost({
  engine: 'inngest',
  getMastra: getSharedMastra,
  wrapAgent: (agent: Agent) => wrap({ agent, inngest: getSharedInngest() }),
});

const globalState = globalThis as {
  __inngestAimock?: { utils: object; ready: Promise<void>; teardown: () => Promise<void> };
};

beforeAll(async () => {
  const previous = globalState.__inngestAimock;
  // A scenario that calls `vi.resetModules()` to stand in for another process leaves the files this worker runs
  // next with fresh test utils that hold no Mastra. Stop the servers the old utils started and start them again.
  if (previous?.utils !== testUtils) {
    globalState.__inngestAimock = {
      utils: testUtils,
      teardown: () => teardownSharedTestInfrastructure({ forceClose: true }),
      ready: (async () => {
        if (previous) {
          await previous.ready.catch(() => {});
          await previous.teardown();
        }
        await setupSharedTestInfrastructure({
          backgroundTasks: { enabled: true, globalConcurrency: 5, perAgentConcurrency: 3 },
        });
      })(),
    };
    if (!previous) process.once('beforeExit', () => void globalState.__inngestAimock?.teardown());
  }
  await globalState.__inngestAimock!.ready;
}, 60_000);
