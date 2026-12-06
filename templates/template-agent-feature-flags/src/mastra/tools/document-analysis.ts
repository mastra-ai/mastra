import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { featureFlags } from '../../configs/feature-flags.ts';
import { flagRequestContextSchema, readFlag } from '../core/feature-flags/request-context.ts';
import { runDocumentAnalysis, protectedStopSchema } from '../core/feature-flags/protected-actions.ts';

export const documentAnalysis = createTool({
  id: 'document-analysis',
  description: 'Extract headings, unchecked action items, and word count from a support document supplied by the user.',
  inputSchema: z.object({
    document: z
      .string()
      .max(16_000, 'Document input must contain at most 16,000 characters including surrounding whitespace.')
      .refine(document => {
        const length = document.trim().length;
        return length >= 1 && length <= 12_000;
      }, 'Document must contain between 1 and 12,000 characters after trimming surrounding whitespace.')
      .describe('Markdown document with 1 to 12,000 characters after trimming surrounding whitespace.'),
  }),
  outputSchema: z.union([
    protectedStopSchema,
    z.object({
      wordCount: z.number().int().nonnegative(),
      headings: z.array(z.string()),
      actionItems: z.array(z.string()),
    }),
  ]),
  requestContextSchema: flagRequestContextSchema,
  execute: async ({ document }, { requestContext, abortSignal, mastra, tracingContext }) => {
    if (readFlag(requestContext, featureFlags.advancedDocumentAnalysis.key)?.value !== true) {
      throw new Error('Document analysis is unavailable for this execution.');
    }

    return runDocumentAnalysis(requestContext, document, abortSignal, mastra, tracingContext);
  },
});
