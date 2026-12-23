import type { DatasetsFilters } from '@mastra/playground-ui/domains/datasets';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  TARGET_ID_PARAM,
  TARGET_TYPE_PARAM,
  useTargetFilterParams,
} from '@/domains/shared/hooks/use-target-filter-params';

/**
 * The datasets page filters: the text, experiments and tag filters live in memory, the target in the URL
 * (`?targetType=` / `?targetId=`) so a link reproduces it.
 */
export function useDatasetsFilters() {
  const [, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [experimentFilter, setExperimentFilter] = useState('all');
  const [tagFilter, setTagFilter] = useState('all');
  const { targetType, targetId } = useTargetFilterParams();

  const filters: DatasetsFilters = { search, experimentFilter, tagFilter, targetType, targetId };

  const onFiltersChange = (next: DatasetsFilters) => {
    setSearch(next.search);
    setExperimentFilter(next.experimentFilter);
    setTagFilter(next.tagFilter);
    // Type and id change together in one URL update; an id only makes sense within its type.
    setSearchParams(
      prev => {
        const params = new URLSearchParams(prev);
        const nextTargetId = next.targetType === targetType ? next.targetId : '';
        if (next.targetType) params.set(TARGET_TYPE_PARAM, next.targetType);
        else params.delete(TARGET_TYPE_PARAM);
        if (nextTargetId) params.set(TARGET_ID_PARAM, nextTargetId);
        else params.delete(TARGET_ID_PARAM);
        return params;
      },
      { replace: true },
    );
  };

  return { filters, onFiltersChange };
}
