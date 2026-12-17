'use client';

import { MetricRow } from '../comparison/metric-row';
import { useExperimentResultPanel } from './experiment-result-panel-context';
import { ExperimentResultPanelEditableTags } from './experiment-result-panel-editable-tags';
import { ComputedTag } from '@/domains/observability';
import { IconTag } from '@/ds/icons/central/IconTag';

export interface ExperimentResultPanelTagsProps {
  /** Makes the tags editable (remove via badge, add via picker); they hold still until it settles. */
  onTagsChange?: (tags: string[]) => Promise<unknown>;
  /** Known tags offered by the picker. */
  tagVocabulary?: string[];
}

/** The result's tags: editable with `onTagsChange`, read-only otherwise (and hidden when it has none). */
export function ExperimentResultPanelTags({ onTagsChange, tagVocabulary = [] }: ExperimentResultPanelTagsProps) {
  const { result } = useExperimentResultPanel();
  const tags = Array.isArray(result.tags) ? result.tags : [];
  if (!onTagsChange && tags.length === 0) return null;
  return (
    <MetricRow
      metric={{
        id: 'tags',
        icon: <IconTag />,
        label: 'Tags',
        value: onTagsChange ? (
          <ExperimentResultPanelEditableTags tags={tags} onTagsChange={onTagsChange} tagVocabulary={tagVocabulary} />
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            {tags.map(tag => (
              <ComputedTag key={tag} value={tag}>
                {tag}
              </ComputedTag>
            ))}
          </div>
        ),
        delta: null,
      }}
    />
  );
}
