import type {
  GetAgentResponse,
  GetProcessorResponse,
  GetScorersResponse,
  GetWorkflowResponse,
} from '@mastra/client-js';
import { DATASET_TARGET_TYPES } from '../components/target-type-options';
import type { DatasetTargetType } from '../components/target-type-options';
import { TARGET_ID_FIELD_ID, TARGET_TYPE_FIELD_ID, TARGET_TYPE_LABELS } from '../hooks/target-filter-items';
import type { FilterBarField, FilterBarOption } from '@/ds/components/FilterBar';
import { IconBox } from '@/ds/icons/central/IconBox';
import { IconFingerPrint1 } from '@/ds/icons/central/IconFingerPrint1';
import { hueAccentColor } from '@/utils/colors';

/** The entities of the picked target type, as the host loaded them; the others stay unloaded. */
export interface TargetFilterRegistries {
  agents?: Record<string, Pick<GetAgentResponse, 'name'>>;
  workflows?: Record<string, Pick<GetWorkflowResponse, 'name'>>;
  scorers?: GetScorersResponse;
  processors?: Record<string, Pick<GetProcessorResponse, 'name'>>;
}

function targetOptions(targetType: DatasetTargetType | '', registries: TargetFilterRegistries): FilterBarOption[] {
  if (targetType === 'agent') {
    return Object.entries(registries.agents ?? {}).map(([id, agent]) => ({ value: id, label: agent.name ?? id }));
  }
  if (targetType === 'workflow') {
    return Object.entries(registries.workflows ?? {}).map(([id, workflow]) => ({
      value: id,
      label: workflow.name ?? id,
    }));
  }
  if (targetType === 'scorer') {
    return Object.entries(registries.scorers ?? {}).map(([id, scorer]) => ({
      value: id,
      label: scorer.scorer?.config?.name ?? id,
    }));
  }
  if (targetType === 'processor') {
    return Object.entries(registries.processors ?? {}).map(([id, processor]) => ({
      value: id,
      label: processor.name ?? id,
    }));
  }
  return [];
}

/**
 * `Target type` + `Target` FilterBar fields shared by the list pages scoped to an entity (datasets,
 * experiments, review queue). The target field stays hidden until a type is picked; its suggestions are the
 * entities of that type the host loaded (only that type needs loading).
 */
export function targetFilterFields(
  targetType: DatasetTargetType | '',
  registries: TargetFilterRegistries,
): FilterBarField[] {
  return [
    {
      id: TARGET_TYPE_FIELD_ID,
      label: 'Target type',
      icon: IconBox,
      color: hueAccentColor('purple'),
      operators: ['is'],
      strict: true,
      suggestions: DATASET_TARGET_TYPES.map(type => ({ value: type, label: TARGET_TYPE_LABELS[type] })),
    },
    {
      id: TARGET_ID_FIELD_ID,
      label: targetType ? TARGET_TYPE_LABELS[targetType] : 'Target',
      icon: IconFingerPrint1,
      color: hueAccentColor('pink'),
      operators: ['is'],
      strict: true,
      // Only offered once a type narrows which entities can be picked.
      hidden: !targetType,
      suggestions: targetOptions(targetType, registries),
    },
  ];
}
