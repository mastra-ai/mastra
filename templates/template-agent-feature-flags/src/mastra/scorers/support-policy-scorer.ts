import { createScorer } from '@mastra/core/evals';
import { z } from 'zod';

// Explicit example tasks make the policy deterministic; no prompt classification is involved.
const releasePolicyInputSchema = z.object({
  task: z.enum(['document-analysis', 'general-support']),
  documentAnalysisEnabled: z.boolean(),
});
const releasePolicyOutputSchema = z.object({ toolNames: z.array(z.string()) });

export const releasePolicyScorer = createScorer({
  id: 'support-release-policy',
  name: 'Support release policy',
  description: 'Checks observed tool names against the release policy for an explicit example task.',
  type: { input: releasePolicyInputSchema, output: releasePolicyOutputSchema },
  prepareRun: run => ({
    ...run,
    input: releasePolicyInputSchema.parse(run.input),
    output: releasePolicyOutputSchema.parse(run.output),
  }),
}).generateScore(({ run }) => {
  const { input, output } = run;
  const { toolNames } = output;
  const required = input?.task === 'document-analysis' && input.documentAnalysisEnabled;
  return required
    ? Number(toolNames.length > 0 && toolNames.every(name => name === 'analyzeDocument'))
    : Number(toolNames.length === 0);
});
