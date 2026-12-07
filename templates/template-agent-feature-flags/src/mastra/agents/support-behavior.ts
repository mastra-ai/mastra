import type { AgentConfig } from '@mastra/core/agent';
import type { z } from 'zod';
import { featureFlags } from '../../configs/feature-flags.ts';
import { supportSettings } from '../../configs/support.ts';
import { flagRequestContextSchema } from '../core/feature-flags/request-context.ts';
import { documentAnalysis } from '../tools/document-analysis.ts';

type SupportTools = Record<string, typeof documentAnalysis>;
type SupportConfig = AgentConfig<string, SupportTools, undefined, z.infer<typeof flagRequestContextSchema>>;
const { advancedDocumentAnalysis, experimentalModel } = featureFlags;

export function supportBehavior(instructions: string) {
  return {
    requestContextSchema: flagRequestContextSchema,
    instructions: ({ requestContext }) => {
      const canAnalyze = advancedDocumentAnalysis.read(requestContext);
      const documentInstructions = canAnalyze
        ? 'When asked to analyze a supplied document, use the analyzeDocument tool.'
        : 'Use the details provided in the request and ask for any missing information.';
      return `${instructions} ${documentInstructions}`;
    },
    model: ({ requestContext }) => supportSettings.models[experimentalModel.read(requestContext)],
    tools: ({ requestContext }): SupportTools =>
      advancedDocumentAnalysis.read(requestContext) ? { analyzeDocument: documentAnalysis } : {},
  } satisfies Pick<SupportConfig, 'instructions' | 'model' | 'tools' | 'requestContextSchema'>;
}
