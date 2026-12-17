import type {
  DatasetExperiment,
  GetAgentResponse,
  GetProcessorResponse,
  GetScorerResponse,
  GetWorkflowResponse,
} from '@mastra/client-js';
import { AgentIcon } from '@/ds/icons/AgentIcon';
import { ProcessorIcon } from '@/ds/icons/ProcessorIcon';
import { ScorersIcon } from '@/ds/icons/ScorersIcon';
import { WorkflowIcon } from '@/ds/icons/WorkflowIcon';

export const TARGET_ICON = {
  agent: AgentIcon,
  'agent-controller': AgentIcon,
  workflow: WorkflowIcon,
  scorer: ScorersIcon,
  processor: ProcessorIcon,
} as const;

export const TARGET_LABEL = {
  agent: 'Agent',
  'agent-controller': 'Agent controller',
  workflow: 'Workflow',
  scorer: 'Scorer',
  processor: 'Processor',
} as const;

export const EXTERNAL_TARGET_LABEL = 'External (caller-run)';

export interface TargetRegistries {
  agents?: Record<string, GetAgentResponse>;
  workflows?: Record<string, GetWorkflowResponse>;
  scorers?: Record<string, GetScorerResponse>;
  processors?: Record<string, GetProcessorResponse>;
}

/** Human-readable name of the experiment target, falling back to the raw id. */
export function resolveTargetName(
  experiment: Pick<DatasetExperiment, 'targetType' | 'targetId'>,
  { agents, workflows, scorers, processors }: TargetRegistries,
): string {
  const { targetType, targetId } = experiment;
  if (!targetId) return EXTERNAL_TARGET_LABEL;
  switch (targetType) {
    case 'agent':
      return agents?.[targetId]?.name ?? targetId;
    case 'workflow':
      return workflows?.[targetId]?.name ?? targetId;
    case 'scorer':
      return scorers?.[targetId]?.scorer?.config?.name ?? targetId;
    case 'processor':
      return processors?.[targetId]?.name ?? targetId;
    default:
      return targetId;
  }
}
