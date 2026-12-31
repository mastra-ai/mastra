import type { StudioWorkflowPolicies } from '../mastra/server/studio-workflow.ts';
import { createSupportWorkflowContext, supportInputSchema } from '../mastra/workflows/support-workflow.ts';

/** Enables execution in local Studio by Mastra workflow registration key. */
export const studioWorkflows = {
  supportWorkflow: {
    inputSchema: supportInputSchema,
    prepare({ exampleProfile, requestContext }) {
      if (!exampleProfile) return { status: 400, error: 'Select an example profile.' };
      createSupportWorkflowContext(exampleProfile, requestContext);
    },
  },
} satisfies StudioWorkflowPolicies;
