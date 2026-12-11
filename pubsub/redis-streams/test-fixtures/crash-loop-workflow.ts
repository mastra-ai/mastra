import { appendFileSync } from 'node:fs';
import { createStep, createWorkflow } from '@mastra/core/workflows/evented';
import { z } from 'zod';

// An evented workflow whose only step kills the process that runs it, every time.
export const crashLoop = createWorkflow({
  id: 'crash-loop',
  inputSchema: z.object({}),
  outputSchema: z.object({}),
})
  .then(
    createStep({
      id: 'crash',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      execute: async () => {
        appendFileSync(process.env.ATTEMPTS_FILE!, `${process.pid}\n`);
        process.kill(process.pid, 'SIGKILL');
        return {};
      },
    }),
  )
  .commit();
