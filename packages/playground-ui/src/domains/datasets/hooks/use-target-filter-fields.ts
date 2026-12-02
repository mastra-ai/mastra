import { useAgents } from '@mastra/react/hooks/agents';
import { useProcessors } from '@mastra/react/hooks/processors';
import { useWorkflows } from '@mastra/react/hooks/workflows';
import { useMemo } from 'react';
import { DATASET_TARGET_TYPES } from '../components/target-type-options';
import type { DatasetTargetType } from '../components/target-type-options';
import { TARGET_ID_FIELD_ID, TARGET_TYPE_FIELD_ID, TARGET_TYPE_LABELS } from './target-filter-items';
import { useScorers } from '@/domains/scores/hooks';
import type { FilterBarField } from '@/ds/components/FilterBar';
import { IconBox } from '@/ds/icons/central/IconBox';
import { IconFingerPrint1 } from '@/ds/icons/central/IconFingerPrint1';
import { hueAccentColor } from '@/utils/colors';

/**
 * `Target type` + `Target` FilterBar fields shared by the list pages scoped to an entity
 * (datasets, experiments, review queue). The target field stays hidden until a type is picked,
 * and only the entities of that type are fetched.
 */
export function useTargetFilterFields(targetType: DatasetTargetType | ''): FilterBarField[] {
  const { data: agents } = useAgents({ queryOptions: { enabled: targetType === 'agent' } });
  const { data: workflows } = useWorkflows({ queryOptions: { enabled: targetType === 'workflow' } });
  const { data: scorers } = useScorers({ queryOptions: { enabled: targetType === 'scorer' } });
  const { data: processors } = useProcessors({ queryOptions: { enabled: targetType === 'processor' } });

  return useMemo<FilterBarField[]>(() => {
    const targetOptions =
      targetType === 'agent'
        ? Object.entries(agents ?? {}).map(([id, agent]) => ({ value: id, label: agent.name ?? id }))
        : targetType === 'workflow'
          ? Object.entries(workflows ?? {}).map(([id, workflow]) => ({ value: id, label: workflow.name ?? id }))
          : targetType === 'scorer'
            ? Object.entries(scorers ?? {}).map(([id, scorer]) => ({
                value: id,
                label: scorer.scorer?.config?.name ?? id,
              }))
            : targetType === 'processor'
              ? Object.entries(processors ?? {}).map(([id, processor]) => ({ value: id, label: processor.name ?? id }))
              : [];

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
        suggestions: targetOptions,
      },
    ];
  }, [targetType, agents, workflows, scorers, processors]);
}
