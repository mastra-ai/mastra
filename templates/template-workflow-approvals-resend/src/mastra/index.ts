import { Mastra } from '@mastra/core/mastra';
import { composeApprovalRuntime } from './bootstrap.ts';
import { startDevRecoveryWorker } from './runtime.ts';

const runtime = composeApprovalRuntime(() => mastra);

export const mastra = new Mastra({
  ...runtime.configuration,
  // Mastra CLI extracts the server option directly from this object.
  server: runtime.server,
});

await startDevRecoveryWorker(mastra);
