import { fileURLToPath } from 'node:url';
// @ts-ignore
import { scoreTracesWorkflow } from '@mastra/core/evals/scoreTraces';
import { mastra } from '#mastra';
import { createNodeServer, getToolExports } from '#server';
import { tools } from '#tools';

// The packaged server lives outside the generated entry's Studio directory.
process.env.MASTRA_STUDIO_PATH ||= fileURLToPath(new URL('./studio', import.meta.url));
// @ts-ignore
await createNodeServer(mastra, {
  studio: true,
  isDev: true,
  tools: getToolExports(tools),
});

if (mastra.getStorage()) {
  mastra.__registerInternalWorkflow(scoreTracesWorkflow);
}
