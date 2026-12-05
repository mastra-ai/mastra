import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { featureFlags } from '../../configs/feature-flags.ts';
import { flagRequestContextSchema, readFlag } from '../core/feature-flags/request-context.ts';
import { runDocumentAnalysis, protectedStopSchema } from '../core/feature-flags/protected-actions.ts';

export const documentAnalysis = createTool({
  id: 'document-analysis',
  description: 'Extract headings, unchecked action items, and word count from a support document supplied by the user.',
  inputSchema: z.object({ document: z.string().trim().min(1).max(12_000) }),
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

    return runDocumentAnalysis(
      requestContext,
      () => {
        const lines = document.split(/\r?\n/);
        return {
          wordCount: document.match(/[\p{L}\p{N}]+/gu)?.length ?? 0,
          headings: lines.flatMap(line => line.match(/^\s{0,3}#{1,6}\s+(.+)$/)?.[1]?.trim() ?? []),
          actionItems: lines.flatMap(line => line.match(/^\s*[-*+]\s+\[ \]\s+(.+)$/)?.[1]?.trim() ?? []),
        };
      },
      abortSignal,
      mastra,
      tracingContext,
    );
  },
});
