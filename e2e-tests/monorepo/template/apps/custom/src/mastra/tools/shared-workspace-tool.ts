import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { roundToOneNumber } from '@inner/hello-world';

export const sharedWorkspaceTool = createTool({
  id: 'shared-workspace',
  description: 'Reads shared workspace code from a separate tool entry',
  inputSchema: z.object({
    value: z.number(),
  }),
  execute: async ({ value }) => {
    return { entry: 'shared-workspace-tool', rounded: roundToOneNumber(value) };
  },
});
