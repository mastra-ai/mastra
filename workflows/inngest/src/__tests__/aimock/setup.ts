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
import type { Agent, RunHooks } from '@mastra/core/agent';
import { setScenarioEngineHost } from '@mastra/core/loop/test-utils/aimock/aimock-scenario';
import { beforeAll } from 'vitest';

// Start at 5100+ so worker ports stay clear of the default test ports (4100/4101) and `mastra dev` (4111).
const PORTS_PER_WORKER = 10;
process.env.INNGEST_TEST_PORT_OFFSET ??= String(1000 + PORTS_PER_WORKER * Number(process.env.VITEST_POOL_ID ?? 1));

// Imported after the port offset is set: the test utils read it at load time.
const { createInngestAgent } = await import('../../durable-agent');
const { getSharedInngest, getSharedMastra, setupSharedTestInfrastructure, teardownSharedTestInfrastructure } =
  await import('../durable-agent.test.utils');

// Vitest runs this file again for every test file, but the shared Mastra is built once, so its
// run hooks read the current scenario's from global state rather than from this module.
const globalState = globalThis as { __inngestAimockReady?: Promise<void>; __inngestAimockRunHooks?: RunHooks };
const runHooks: RunHooks = {
  onStepFinish: event => globalState.__inngestAimockRunHooks?.onStepFinish?.(event),
  onFinish: event => globalState.__inngestAimockRunHooks?.onFinish?.(event),
  onError: event => globalState.__inngestAimockRunHooks?.onError?.(event),
  onSuspend: event => globalState.__inngestAimockRunHooks?.onSuspend?.(event),
  onTitleGenerated: event => globalState.__inngestAimockRunHooks?.onTitleGenerated?.(event),
};

setScenarioEngineHost({
  engine: 'inngest',
  getMastra: getSharedMastra,
  wrapAgent: (agent: Agent) => createInngestAgent({ agent, inngest: getSharedInngest() }),
  setMastraRunHooks: hooks => {
    globalState.__inngestAimockRunHooks = hooks;
  },
});

beforeAll(async () => {
  if (!globalState.__inngestAimockReady) {
    globalState.__inngestAimockReady = setupSharedTestInfrastructure({
      backgroundTasks: { enabled: true, globalConcurrency: 5, perAgentConcurrency: 3 },
      runHooks,
    });
    process.once('beforeExit', () => void teardownSharedTestInfrastructure());
  }
  await globalState.__inngestAimockReady;
}, 60_000);
