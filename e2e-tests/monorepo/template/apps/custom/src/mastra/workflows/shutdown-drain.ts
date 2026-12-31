import { createStep, createWorkflow } from '@mastra/core/workflows/evented';
import { z } from 'zod';

export const SHUTDOWN_DRAIN_WORKFLOW_MARKER = 'shutdown-drain-workflow:finished';

const slowStep = createStep({
  id: 'slow-step',
  inputSchema: z.object({}),
  outputSchema: z.object({ done: z.boolean() }),
  execute: async () => {
    console.log('shutdown-drain-workflow:started');
    await new Promise(resolve => setTimeout(resolve, 1000));
    return { done: true };
  },
});

// A separate step, because stopping the workers alone already waits for the step in flight.
// Only `mastra.shutdown()` keeps them running until the whole run has finished.
const finishStep = createStep({
  id: 'finish-step',
  inputSchema: z.object({ done: z.boolean() }),
  outputSchema: z.object({ done: z.boolean() }),
  execute: async () => {
    // The E2E tests watch the process's stdout for this marker to prove the
    // in-flight evented run finished before the process exited on SIGTERM.
    console.log(SHUTDOWN_DRAIN_WORKFLOW_MARKER);
    return { done: true };
  },
});

export const shutdownDrainWorkflow = createWorkflow({
  id: 'shutdown-drain-workflow',
  inputSchema: z.object({}),
  outputSchema: z.object({ done: z.boolean() }),
})
  .then(slowStep)
  .then(finishStep)
  .commit();
