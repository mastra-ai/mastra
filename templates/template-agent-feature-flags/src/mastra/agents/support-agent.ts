import { Agent } from '@mastra/core/agent';
import { supportAgentIds, supportSettings } from '../../configs/support-settings.ts';
import { featureFlags } from '../../configs/feature-flags.ts';
import { instructionByFlag, modelByFlag, toolsByFlag } from '../core/feature-flags/agent-settings.ts';
import { flagRequestContextSchema } from '../core/feature-flags/request-context.ts';
import { documentAnalysis } from '../tools/document-analysis.ts';

const { advancedDocumentAnalysis, experimentalModel } = featureFlags;

export const supportAgent = new Agent({
  id: supportAgentIds.stable,
  name: 'Support Agent',
  requestContextSchema: flagRequestContextSchema,
  instructions: instructionByFlag(
    advancedDocumentAnalysis,
    supportSettings.documentInstructions,
    supportSettings.instructions.stable,
  ),
  tools: toolsByFlag(advancedDocumentAnalysis, { analyzeDocument: documentAnalysis }),
  model: modelByFlag(experimentalModel, supportSettings.models),
});
